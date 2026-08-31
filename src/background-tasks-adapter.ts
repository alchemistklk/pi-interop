import { randomUUID } from "node:crypto";
import { createBackgroundTasksDisplay } from "./background-tasks-display.ts";
import {
  registerBackgroundWorkProvider,
  type BackgroundWorkItem,
} from "pi-subagents/background-work";
import {
  BACKGROUND_TASK_REQUEST_CHANNEL,
  BACKGROUND_TASK_REQUEST_SCHEMA,
  BACKGROUND_TASK_RESPONSE_CHANNEL,
  BACKGROUND_TASK_TERMINAL_CHANNEL,
  type EventBusLike,
  isTaskMutationResponse,
  parseCapabilitiesResponse,
  parseStatusResponse,
  parseTerminalEvent,
  TERMINAL_TASK_STATUSES,
} from "./contracts.ts";

const PROVIDER_NAME = "pi-background-tasks";
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_IDLE_POLL_INTERVAL_MS = 30_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 5_000;
const MIN_POLL_INTERVAL_MS = 250;
/**
 * The background-tasks service retains every request id it has seen for the
 * lifetime of the session in order to reject duplicates, so an unbounded
 * handshake retry loop against an incompatible service would grow its memory
 * forever. Give up after a bounded number of attempts instead.
 */
const MAX_CAPABILITY_ATTEMPTS = 10;

type TimerMode = "off" | "idle" | "active";

export interface BackgroundTasksAdapterOptions {
  pollIntervalMs?: number;
  idlePollIntervalMs?: number;
  responseTimeoutMs?: number;
  now?: () => number;
  requestId?: () => string;
}

export interface BackgroundTasksAdapter {
  startSession(sessionId: string): void;
  stopSession(): void;
  refresh(): void;
  health(): BackgroundTasksAdapterHealth;
  dispose(): void;
}

export interface BackgroundTasksAdapterHealth {
  sessionId?: string;
  capabilityState: "pending" | "ready" | "unavailable";
  providerRegistered: boolean;
  activeTaskCount: number;
  pollMode: TimerMode;
  lastSuccessAt?: number;
  lastError?: string;
  display: { count: number; lastError?: string };
}

interface PendingRequest {
  requestId: string;
  generation: number;
  sentAt: number;
}

export function createBackgroundTasksAdapter(
  events: EventBusLike,
  options: BackgroundTasksAdapterOptions = {},
): BackgroundTasksAdapter {
  const now = options.now ?? Date.now;
  const display = createBackgroundTasksDisplay(now);
  const requestId = options.requestId ?? randomUUID;
  const pollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const idlePollIntervalMs = Math.max(pollIntervalMs, options.idlePollIntervalMs ?? DEFAULT_IDLE_POLL_INTERVAL_MS);
  const responseTimeoutMs = Math.max(pollIntervalMs, options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS);

  let sessionId: string | undefined;
  let generation = 0;
  let pending: PendingRequest | undefined;
  /** A task-set change observed while a status request was already in flight. */
  let pendingDirty = false;
  let pendingCapabilities: PendingRequest | undefined;
  let capabilityAttempts = 0;
  let capabilityState: BackgroundTasksAdapterHealth["capabilityState"] = "pending";
  let activeIds = new Set<string>();
  /**
   * Ids already observed on the terminal channel. A status response captured
   * before a task finished can arrive after its terminal frame, and terminal
   * publication is latched upstream, so without this the finished task would be
   * resurrected into the projection with no second frame to remove it again.
   */
  let terminalIds = new Set<string>();
  let lastSuccessAt = 0;
  let lastError: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let timerMode: TimerMode = "off";
  let unregisterProvider: (() => void) | undefined;
  let unsubscribeResponse: (() => void) | undefined;
  let unsubscribeTerminal: (() => void) | undefined;

  const listActiveWork = (): readonly BackgroundWorkItem[] => {
    if (!sessionId) return [];
    return [...activeIds].sort().map((id) => ({ id, sessionId: sessionId! }));
  };

  /**
   * Poll only as fast as the current state needs. Status polling costs the
   * owning extension one retained request id per request, so a session with no
   * background work must not keep asking every second. Discovery still happens
   * promptly through the tool_result refresh in the extension entrypoint, the
   * terminal wake channel, and reconcile; the idle heartbeat is the backstop
   * for tasks started outside those paths.
   */
  const desiredTimerMode = (): TimerMode => {
    if (!sessionId || capabilityState === "unavailable") return "off";
    if (capabilityState === "pending") return "active";
    return activeIds.size > 0 ? "active" : "idle";
  };

  const syncTimer = (): void => {
    const mode = desiredTimerMode();
    if (mode === timerMode) return;
    if (timer) clearInterval(timer);
    timer = undefined;
    timerMode = mode;
    if (mode === "off") return;
    timer = setInterval(refresh, mode === "active" ? pollIntervalMs : idlePollIntervalMs);
    timer.unref?.();
  };

  const registerProvider = (): void => {
    if (unregisterProvider) return;
    unregisterProvider = registerBackgroundWorkProvider({
      name: PROVIDER_NAME,
      wakeChannels: [BACKGROUND_TASK_TERMINAL_CHANNEL],
      listActiveWork,
      reconcile: ({ sessionId: requestedSessionId }) => reconcile(requestedSessionId),
    });
  };

  const requestCapabilities = (): void => {
    if (!sessionId || capabilityState !== "pending") return;
    const currentTime = now();
    if (pendingCapabilities && currentTime - pendingCapabilities.sentAt < responseTimeoutMs) return;
    if (pendingCapabilities) {
      lastError = `capabilities response timed out after ${responseTimeoutMs}ms`;
      pendingCapabilities = undefined;
    }
    if (capabilityAttempts >= MAX_CAPABILITY_ATTEMPTS) {
      capabilityState = "unavailable";
      lastError = `pi-background-tasks did not confirm API v1 after ${MAX_CAPABILITY_ATTEMPTS} attempts: ${lastError ?? "no compatible response"}`;
      syncTimer();
      return;
    }
    capabilityAttempts += 1;
    const currentRequestId = requestId();
    pendingCapabilities = { requestId: currentRequestId, generation, sentAt: currentTime };
    try {
      events.emit(BACKGROUND_TASK_REQUEST_CHANNEL, {
        schema_version: BACKGROUND_TASK_REQUEST_SCHEMA,
        request_id: currentRequestId,
        operation: "capabilities",
        payload: {},
      });
    } catch (error) {
      if (pendingCapabilities?.requestId === currentRequestId) pendingCapabilities = undefined;
      capabilityState = "unavailable";
      lastError = error instanceof Error ? error.message : String(error);
      syncTimer();
    }
  };

  const refresh = (): void => {
    if (!sessionId) return;
    if (capabilityState !== "ready") {
      requestCapabilities();
      return;
    }
    const currentTime = now();
    if (pending && currentTime - pending.sentAt < responseTimeoutMs) return;
    if (pending) {
      lastError = `status response timed out after ${responseTimeoutMs}ms`;
      pending = undefined;
    }
    const currentRequestId = requestId();
    pending = { requestId: currentRequestId, generation, sentAt: currentTime };
    try {
      events.emit(BACKGROUND_TASK_REQUEST_CHANNEL, {
        schema_version: BACKGROUND_TASK_REQUEST_SCHEMA,
        request_id: currentRequestId,
        operation: "status",
        payload: {},
      });
    } catch (error) {
      if (pending?.requestId === currentRequestId) pending = undefined;
      lastError = error instanceof Error ? error.message : String(error);
    }
  };

  /**
   * Refresh for an observed task-set change, without losing the change to
   * request coalescing: a status snapshot already in flight may predate it.
   */
  const forceRefresh = (): void => {
    if (pending) {
      pendingDirty = true;
      return;
    }
    refresh();
  };

  /**
   * Refresh ahead of a pi-subagents snapshot, and never throw. pi-subagents
   * turns a provider reconcile failure into an error result for the whole
   * subagent_wait call, which would abort waits on unrelated subagent runs. The
   * fail-closed guarantee is upheld instead by leaving the last known active
   * items projected: an unconfirmed task is never reported as finished, the
   * wait keeps running, and the staleness is visible through health().
   */
  const reconcile = (requestedSessionId: string): void => {
    if (requestedSessionId !== sessionId) return;
    refresh();
  };

  const stopSession = (): void => {
    generation += 1;
    if (timer) clearInterval(timer);
    timer = undefined;
    timerMode = "off";
    unsubscribeResponse?.();
    unsubscribeResponse = undefined;
    unsubscribeTerminal?.();
    unsubscribeTerminal = undefined;
    unregisterProvider?.();
    unregisterProvider = undefined;
    display.clear();
    sessionId = undefined;
    pending = undefined;
    pendingDirty = false;
    pendingCapabilities = undefined;
    capabilityAttempts = 0;
    capabilityState = "pending";
    activeIds = new Set();
    terminalIds = new Set();
    lastSuccessAt = 0;
    lastError = undefined;
  };

  const startSession = (nextSessionId: string): void => {
    if (!nextSessionId.trim()) throw new Error("Pi Interop requires a non-empty session identity.");
    stopSession();
    generation += 1;
    sessionId = nextSessionId;
    display.start(nextSessionId);
    const sessionGeneration = generation;

    unsubscribeResponse = events.on(BACKGROUND_TASK_RESPONSE_CHANNEL, (value) => {
      if (generation !== sessionGeneration) return;
      if (isTaskMutationResponse(value)) {
        forceRefresh();
        return;
      }
      const capabilities = parseCapabilitiesResponse(value);
      if (capabilities && pendingCapabilities && capabilities.request_id === pendingCapabilities.requestId) {
        if (pendingCapabilities.generation !== generation || generation !== sessionGeneration) return;
        pendingCapabilities = undefined;
        if (!capabilities.ok) {
          // Transient by contract: the service rejects requests before its own
          // session_start and while shutting down, so keep retrying.
          lastError = capabilities.error ?? "capabilities request failed";
          syncTimer();
          return;
        }
        if (!capabilities.result?.status) {
          // A well-formed answer that the status capability is absent will not
          // change within this session.
          capabilityState = "unavailable";
          lastError = "background-tasks API v1 status capability unavailable";
          syncTimer();
          return;
        }
        capabilityState = "ready";
        lastSuccessAt = now();
        lastError = undefined;
        registerProvider();
        refresh();
        syncTimer();
        return;
      }
      const response = parseStatusResponse(value);
      if (!response || !pending || response.request_id !== pending.requestId) return;
      if (pending.generation !== generation || generation !== sessionGeneration) return;
      pending = undefined;
      if (!response.ok) {
        lastError = response.error ?? "status request failed";
        if (pendingDirty) {
          pendingDirty = false;
          refresh();
        }
        return;
      }
      const tasks = response.result!.tasks;
      const reported = new Set(tasks.map((task) => task.id));
      for (const id of terminalIds) if (!reported.has(id)) terminalIds.delete(id);
      activeIds = new Set(
        tasks
          .filter((task) => !TERMINAL_TASK_STATUSES.has(task.status) && !terminalIds.has(task.id))
          .map((task) => task.id),
      );
      lastSuccessAt = now();
      lastError = undefined;
      syncTimer();
      display.sync(tasks.filter((task) => !terminalIds.has(task.id) || TERMINAL_TASK_STATUSES.has(task.status)));
      if (pendingDirty) {
        pendingDirty = false;
        refresh();
      }
    });

    unsubscribeTerminal = events.on(BACKGROUND_TASK_TERMINAL_CHANNEL, (value) => {
      const terminal = parseTerminalEvent(value);
      if (!terminal || generation !== sessionGeneration || !TERMINAL_TASK_STATUSES.has(terminal.task.status)) return;
      terminalIds.add(terminal.task.id);
      activeIds.delete(terminal.task.id);
      lastSuccessAt = now();
      lastError = undefined;
      syncTimer();
      if (capabilityState === "ready") display.sync([terminal.task]);
    });

    refresh();
    syncTimer();
  };

  return {
    startSession,
    stopSession,
    refresh,
    health: () => ({
      ...(sessionId ? { sessionId } : {}),
      capabilityState,
      providerRegistered: unregisterProvider !== undefined,
      activeTaskCount: activeIds.size,
      pollMode: timerMode,
      display: display.health(),
      ...(lastSuccessAt > 0 ? { lastSuccessAt } : {}),
      ...(lastError ? { lastError } : {}),
    }),
    dispose: stopSession,
  };
}
