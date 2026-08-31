import {
  createBackgroundTasksAdapter,
  type BackgroundTasksAdapter,
  type BackgroundTasksAdapterHealth,
} from "./src/background-tasks-adapter.ts";
import type { EventBusLike } from "./src/contracts.ts";

interface SessionManagerLike {
  getSessionFile(): string | null | undefined;
  getSessionId(): string | null | undefined;
}

interface ExtensionContextLike {
  sessionManager: SessionManagerLike;
}

interface ToolResultEventLike {
  toolName?: string;
}

interface PiExtensionHost {
  events: EventBusLike;
  on(event: string, handler: (...args: any[]) => unknown): void;
}

export interface PiInteropHealth {
  backgroundTasks?: BackgroundTasksAdapterHealth;
  lastError?: string;
}

const BACKGROUND_REFRESH_TOOLS = new Set([
  "bg_run",
  "bg_run_pi_attested",
  "bg_kill",
  "fusion_reason",
  "fusion_investigate",
  "fusion_research",
  "fusion_validate",
]);

let installedAdapter: BackgroundTasksAdapter | undefined;
let lastInstallError: string | undefined;

function sessionIdentity(context: ExtensionContextLike): string | undefined {
  return context.sessionManager.getSessionFile() ?? context.sessionManager.getSessionId() ?? undefined;
}

/**
 * Read-only local diagnostics for the installed adapter. This is not a
 * model-facing Pi tool and cannot control background tasks.
 */
export function piInteropHealth(): PiInteropHealth {
  return {
    ...(installedAdapter ? { backgroundTasks: installedAdapter.health() } : {}),
    ...(lastInstallError ? { lastError: lastInstallError } : {}),
  };
}

export function installPiInterop(pi: PiExtensionHost): void {
  installedAdapter?.dispose();
  const backgroundTasks = createBackgroundTasksAdapter(pi.events);
  installedAdapter = backgroundTasks;
  lastInstallError = undefined;

  pi.on("session_start", (_event: unknown, context: ExtensionContextLike) => {
    const identity = sessionIdentity(context);
    if (!identity) {
      // Stay disabled rather than failing the session: this adapter is an
      // optional enhancement, and the reason is readable through piInteropHealth().
      lastInstallError = "Pi Interop could not resolve the current session identity; the adapter stays disabled.";
      return;
    }
    lastInstallError = undefined;
    backgroundTasks.startSession(identity);
  });

  pi.on("tool_result", (event: ToolResultEventLike) => {
    if (event.toolName && BACKGROUND_REFRESH_TOOLS.has(event.toolName)) backgroundTasks.refresh();
  });

  pi.on("session_shutdown", () => {
    backgroundTasks.stopSession();
  });
}

export default installPiInterop;
