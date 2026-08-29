import { createBackgroundTasksAdapter } from "./src/background-tasks-adapter.js";
import type { EventBusLike } from "./src/contracts.js";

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

const BACKGROUND_REFRESH_TOOLS = new Set([
  "bg_run",
  "bg_run_pi_attested",
  "bg_kill",
  "fusion_reason",
  "fusion_investigate",
  "fusion_research",
  "fusion_validate",
]);

function sessionIdentity(context: ExtensionContextLike): string {
  const id = context.sessionManager.getSessionFile() ?? context.sessionManager.getSessionId();
  if (!id) throw new Error("Pi Interop could not resolve the current session identity.");
  return id;
}

export function installPiInterop(pi: PiExtensionHost): void {
  const backgroundTasks = createBackgroundTasksAdapter(pi.events);

  pi.on("session_start", (_event: unknown, context: ExtensionContextLike) => {
    backgroundTasks.startSession(sessionIdentity(context));
  });

  pi.on("tool_result", (event: ToolResultEventLike) => {
    if (event.toolName && BACKGROUND_REFRESH_TOOLS.has(event.toolName)) backgroundTasks.refresh();
  });

  pi.on("session_shutdown", () => {
    backgroundTasks.stopSession();
  });
}

export default installPiInterop;
