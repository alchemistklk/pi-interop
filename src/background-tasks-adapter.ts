import { randomUUID } from "node:crypto";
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
  parseCapabilitiesResponse,
  parseStatusResponse,
  parseTerminalEvent,
} from "./contracts.js";

const PROVIDER_NAME = "pi-background-tasks";
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 5_000;
const MIN_POLL_INTERVAL_MS = 250;

export interface BackgroundTasksAdapterOptions {
  pollIntervalMs?: number;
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
  lastSuccessAt?: number;
  lastError?: string;
}

interface PendingRefresh {
  requestId: string;
  generation: number;
  sentAt: number;
}

interface PendingCapabilities {
  requestId: string;
  generation: number;
  sentAt: number;
}

export function createBackgroundTasksAdapter(
  events: EventBusLike,
  options: BackgroundTasksAdapterOptions = {},
): BackgroundTasksAdapter {
  const now = options.now ?? Date.now;
  const requestId = options.requestId ?? randomUUID;
  const pollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const responseTimeoutMs = Math.max(pollIntervalMs, options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS);

  let sessionId: string | undefined;
  let generation = 0;
  let pending: PendingRefresh | undefined;
  let pendingCapabilities: PendingCapabilities | undefined;
  let capabilityState: BackgroundTasksAdapterHealth["capabilityState"] = "pending";
  let activeIds = new Set<string>();
  let lastSuccessAt = 0;
  let lastError: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let unregisterProvider: (() => void) | undefined;
  let unsubscribeResponse: (() => void) | undefined;
  let unsubscribeTerminal: (() => void) | undefined;

  const listActiveWork = (): readonly BackgroundWorkItem[] => {
    if (!sessionId) return [];
    return [...activeIds].sort().map((id) => ({ id, sessionId: sessionId! }));
  };

  const registerProvider = (): void => {
    if (unregisterProvider) return;
    unregisterProvider = registerBackgroundWorkProvider({
      name: PROVIDER_NAME,
      wakeChannels: [BACKGROUND_TASK_TERMINAL_CHANNEL],
      listActiveWork,
      reconcile: ({ sessionId: requestedSessionId, nowMs }) => reconcile(requestedSessionId, nowMs),
    });
  };

  const requestCapabilities = (): void => {
    if (!sessionId || capabilityState === "ready") return;
    const currentTime = now();
    if (pendingCapabilities && currentTime - pendingCapabilities.sentAt < responseTimeoutMs) return;
    if (pendingCapabilities) {
      lastError = `capabilities response timed out after ${responseTimeoutMs}ms`;
      pendingCapabilities = undefined;
    }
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
    const currentGeneration = generation;
    const currentRequestId = requestId();
    pending = { requestId: currentRequestId, generation: currentGeneration, sentAt: currentTime };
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

  const reconcile = (requestedSessionId: string, currentTime: number): void => {
    if (requestedSessionId !== sessionId) return;
    refresh();
    if (capabilityState !== "ready") {
      throw new Error(`pi-background-tasks capabilities unavailable: ${lastError ?? "awaiting compatible response"}`);
    }
    if (activeIds.size > 0 && lastError && currentTime - lastSuccessAt >= responseTimeoutMs) {
      throw new Error(`pi-background-tasks status unavailable: ${lastError}`);
    }
  };

  const stopSession = (): void => {
    generation += 1;
    if (timer) clearInterval(timer);
    timer = undefined;
    unsubscribeResponse?.();
    unsubscribeResponse = undefined;
    unsubscribeTerminal?.();
    unsubscribeTerminal = undefined;
    unregisterProvider?.();
    unregisterProvider = undefined;
    sessionId = undefined;
    pending = undefined;
    pendingCapabilities = undefined;
    capabilityState = "pending";
    activeIds = new Set();
    lastSuccessAt = 0;
    lastError = undefined;
  };

  const startSession = (nextSessionId: string): void => {
    if (!nextSessionId.trim()) throw new Error("Pi Interop requires a non-empty session identity.");
    stopSession();
    generation += 1;
    sessionId = nextSessionId;
    const sessionGeneration = generation;

    unsubscribeResponse = events.on(BACKGROUND_TASK_RESPONSE_CHANNEL, (value) => {
      const capabilities = parseCapabilitiesResponse(value);
      if (capabilities && pendingCapabilities && capabilities.request_id === pendingCapabilities.requestId) {
        if (pendingCapabilities.generation !== generation || generation !== sessionGeneration) return;
        pendingCapabilities = undefined;
        if (!capabilities.ok || !capabilities.result?.status) {
          capabilityState = "unavailable";
          lastError = capabilities.error ?? "background-tasks API v1 status capability unavailable";
          return;
        }
        capabilityState = "ready";
        lastSuccessAt = now();
        lastError = undefined;
        registerProvider();
        refresh();
        return;
      }
      const response = parseStatusResponse(value);
      if (!response || !pending || response.request_id !== pending.requestId) return;
      if (pending.generation !== generation || generation !== sessionGeneration) return;
      pending = undefined;
      if (!response.ok) {
        lastError = response.error ?? "status request failed";
        return;
      }
      activeIds = new Set(response.result!.tasks.filter((task) => task.status === "running").map((task) => task.id));
      lastSuccessAt = now();
      lastError = undefined;
    });

    unsubscribeTerminal = events.on(BACKGROUND_TASK_TERMINAL_CHANNEL, (value) => {
      const terminal = parseTerminalEvent(value);
      if (!terminal || generation !== sessionGeneration) return;
      activeIds.delete(terminal.task.id);
      lastSuccessAt = now();
      lastError = undefined;
    });

    refresh();
    timer = setInterval(refresh, pollIntervalMs);
    timer.unref?.();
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
      ...(lastSuccessAt > 0 ? { lastSuccessAt } : {}),
      ...(lastError ? { lastError } : {}),
    }),
    dispose: stopSession,
  };
}
