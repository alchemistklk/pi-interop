import * as externalRuns from "pi-subagents/external-runs";
import type { ExternalRun } from "pi-subagents/external-runs";
import type { BackgroundTaskSnapshot } from "./contracts.ts";

const SOURCE = "pi-background-tasks";
const MAX_CARDS = 20;
const active = (run: ExternalRun): boolean => run.state === "running" || run.state === "queued";

function project(task: BackgroundTaskSnapshot, sessionId: string, now: number, previous?: ExternalRun): ExternalRun {
  const state = task.status === "killed" ? "stopped"
    : task.status === "completed" || task.status === "failed" || task.status === "queued" ? task.status : "running";
  const currentAction = state === "running" ? "Running" : state === "queued" ? "Queued"
    : state === "completed" ? "Completed" : state === "failed" ? "Failed" : "Stopped";
  const summary = [
    currentAction,
    task.exitCode !== undefined ? `exit code ${task.exitCode}` : undefined,
    task.signal ? `signal ${task.signal}` : undefined,
    task.error,
  ].filter(Boolean).join(" · ");
  return {
    id: `${SOURCE}/${task.id}`,
    sessionId,
    source: SOURCE,
    label: task.name ?? previous?.label ?? `Background task ${task.id}`,
    state,
    startedAt: task.startTime ?? previous?.startedAt ?? now,
    // Repeated identical polling must not make a card look newly updated.
    updatedAt: previous?.updatedAt ?? now,
    ...(!["running", "queued"].includes(state) ? { endedAt: task.endTime ?? previous?.endedAt ?? now } : {}),
    currentAction,
    preview: summary,
    ...(task.outputPath ?? previous?.transcriptPath ? { transcriptPath: task.outputPath ?? previous?.transcriptPath } : {}),
  };
}

/** A bounded display cache only. No task control, file reads or extra polling. */
export function createBackgroundTasksDisplay(now: () => number) {
  let sessionId: string | undefined;
  let lastError: string | undefined;
  const owned = new Map<string, ExternalRun>();

  const remove = (id: string): void => {
    if (!sessionId) return;
    try {
      externalRuns.unregisterExternalRun(sessionId, id);
      owned.delete(id);
    } catch {
      lastError = "Could not remove a background-task display record.";
    }
  };

  const clear = (): void => {
    for (const id of owned.keys()) remove(id);
    owned.clear();
    sessionId = undefined;
  };

  return {
    start(nextSessionId: string) {
      clear();
      sessionId = nextSessionId;
      lastError = undefined;
    },
    sync(tasks: readonly BackgroundTaskSnapshot[]) {
      if (!sessionId) return;
      if (externalRuns.EXTERNAL_RUN_REGISTRY_VERSION !== 2) {
        lastError = "Fleet display requires external-runs protocol v2; waiting is unaffected.";
        return;
      }
      lastError = undefined;
      const candidates = new Map(owned);
      for (const task of tasks) {
        const id = `${SOURCE}/${task.id}`;
        const previous = candidates.get(id);
        // Final display state is monotonic, just like the wait projection.
        if (previous && !active(previous)) continue;
        candidates.set(id, project(task, sessionId, now(), previous));
      }
      const selected = [...candidates.values()].sort((a, b) =>
        Number(active(b)) - Number(active(a))
        || (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt)
        || a.id.localeCompare(b.id),
      ).slice(0, MAX_CARDS);
      const retained = new Set(selected.map((run) => run.id));
      for (const id of owned.keys()) if (!retained.has(id)) remove(id);
      for (const run of selected) {
        try {
          const previous = owned.get(run.id);
          if (previous && JSON.stringify(previous) === JSON.stringify(run)) continue;
          const { id, sessionId: identity, source: _source, ...update } = run;
          const published = previous ? { ...run, updatedAt: now() } : run;
          if (previous) externalRuns.updateExternalRun(identity, id, { ...update, updatedAt: published.updatedAt });
          else externalRuns.registerExternalRun(published);
          owned.set(id, published);
        } catch {
          // Collision/capacity/validation failure belongs to display health,
          // never to the owning task's state or subagent_wait reconciliation.
          lastError = "Could not publish a background-task display record; waiting is unaffected.";
        }
      }
    },
    clear,
    health: () => ({ count: owned.size, ...(lastError ? { lastError } : {}) }),
  };
}
