import { writeFile } from "node:fs/promises";
import { snapshotBackgroundWork } from "pi-subagents/background-work";
import { snapshotExternalRuns } from "pi-subagents/external-runs";

const REQUEST_CHANNEL = "pi-background-tasks:request:v1";
const RESPONSE_CHANNEL = "pi-background-tasks:response:v1";
const TERMINAL_CHANNEL = "pi-background-tasks:terminal:v1";

function waitForEvent(pi: any, channel: string, matches: (payload: any) => boolean): Promise<any> {
  return new Promise((resolve) => {
    const unsubscribe = pi.events.on(channel, (payload: any) => {
      if (!matches(payload)) return;
      unsubscribe();
      resolve(payload);
    });
  });
}

export default function installE2eProbe(pi: any): void {
  pi.registerCommand("interop-e2e", {
    description: "Internal no-model pi-interop end-to-end verification.",
    handler: async (_args: string, ctx: any) => {
      const resultPath = process.env.PI_INTEROP_E2E_RESULT;
      if (!resultPath) throw new Error("PI_INTEROP_E2E_RESULT is required");
      const sessionId = ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId();
      if (!sessionId) throw new Error("Pi session identity is unavailable");

      const requestId = `interop-e2e-${Date.now()}`;
      const runResponse = waitForEvent(
        pi,
        RESPONSE_CHANNEL,
        (payload) => payload?.request_id === requestId && payload?.operation === "run",
      );
      pi.events.emit(REQUEST_CHANNEL, {
        schema_version: "pi-background-tasks.extension-request.v1",
        request_id: requestId,
        operation: "run",
        payload: {
          name: "interop e2e",
          command: `"${process.execPath}" -e "setTimeout(() => {}, 3000)"`,
          isAgent: false,
          notifyOnCompletion: false,
          triggerOnCompletion: false,
        },
      });
      const started = await runResponse;
      if (!started.ok || typeof started.result?.id !== "string") {
        throw new Error(`background run failed: ${started.error ?? "missing task id"}`);
      }
      const taskId = started.result.id;
      const terminal = waitForEvent(pi, TERMINAL_CHANNEL, (payload) => payload?.task?.id === taskId);

      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const projected = snapshotBackgroundWork(sessionId).items;
      if (!projected.some((item) => item.provider === "pi-background-tasks" && item.id === taskId)) {
        throw new Error("running task was not projected into pi-subagents");
      }
      const card = snapshotExternalRuns(sessionId).find((run) => run.id === `pi-background-tasks/${taskId}`);
      if (!card || card.label !== "interop e2e" || card.state !== "running" || card.startedAt !== started.result.startTime) {
        throw new Error("running task did not produce a named FleetView record");
      }

      await terminal;
      const afterTerminal = snapshotBackgroundWork(sessionId).items;
      if (afterTerminal.some((item) => item.provider === "pi-background-tasks" && item.id === taskId)) {
        throw new Error("terminal task remained projected into pi-subagents");
      }
      const finished = snapshotExternalRuns(sessionId).find((run) => run.id === `pi-background-tasks/${taskId}`);
      if (!finished || finished.state !== "completed" || !finished.endedAt || !finished.preview?.includes("exit code 0")) {
        throw new Error("completed task did not retain a final FleetView summary");
      }
      await writeFile(resultPath, JSON.stringify({ taskId, projected: true, terminalRemoved: true, fleetDisplay: true }));
    },
  });
}
