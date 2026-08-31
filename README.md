# pi-interop

Protocol adapters that connect Pi extensions through their official integration surfaces.

`pi-interop` does not add another orchestrator, model tool, workflow engine, or prompt layer. It keeps execution and persistence with the extensions that already own them, then adapts their public lifecycle data at stable seams.

## Current adapter

### `pi-background-tasks` → `pi-subagents`

The first adapter connects:

- `pi-background-tasks` EventBus v1 (`request`, `response`, and `terminal` channels)
- `pi-subagents` Background Work Provider
- `pi-subagents/external-runs` v2 for display-only FleetView records

After both owning extensions and `pi-interop` are loaded, `subagent_wait` includes running `pi-background-tasks` jobs from the same Pi session. It wakes on the background task terminal channel and confirms completion from the provider snapshot.

The adapter:

- adds no model-facing tools;
- does not start, stop, resume, or persist background tasks;
- does not copy task logs or persist a second task history; it caches bounded display metadata only;
- scopes projected work to Pi's canonical current-session identity;
- fails closed if a previously observed active task can no longer be reconciled: the task stays projected and the wait keeps running, so an unconfirmed task is never reported as finished. The adapter deliberately does not throw out of `reconcile`, because `pi-subagents` turns a provider reconcile failure into an error result for the entire `subagent_wait` call, which would also abort waits on unrelated subagent runs. The staleness is visible through `health()`;
- unregisters on session shutdown and re-registers on the next session start;
- stays disabled, rather than failing the session, when Pi exposes no session identity.

Before registering the provider, the adapter requests the background-tasks `capabilities` frame and requires API v1 with `status: true`. An incompatible or unavailable service is not projected into `subagent_wait`. A rejected handshake is retried, because the owning service refuses requests until its own `session_start`, but the retries are bounded so an incompatible service is abandoned instead of polled forever.

### Polling cost

The background-tasks service retains every request id it has seen for the lifetime of the session in order to reject duplicates, and its EventBus contract asks consumers not to poll `status` merely to reconfirm a terminal frame. The adapter therefore polls once per second only while it is tracking active work or completing the handshake, and falls back to a 30-second heartbeat when the session has no background tasks.

Discovery does not depend on that heartbeat. A task started through the background-task tools is picked up from the extension's `tool_result` hook; a task started by another extension over the EventBus is picked up from its `run` response frame, which the adapter is already subscribed to. If a status snapshot was already in flight when the task started, the adapter re-polls rather than trusting the stale snapshot. Completion arrives on the terminal wake channel, and `reconcile` refreshes before each `subagent_wait` snapshot.

### FleetView

After `/reload`, open `/subagents-fleet` in a session with both owning extensions loaded. Background tasks appear as external jobs with their name, state, start/end times, and a bounded completion/failure summary (exit code, signal, and available error). `killed` maps to `stopped`. Missing names fall back to the task ID; missing start times use the first observation time. Unknown non-terminal states remain running. The output path is displayed as a transcript reference; no file is opened and no raw command or log output is copied.

The adapter retains at most 20 cards, preferring active tasks and then recent terminal tasks. Finished cards survive completion until displaced or the session ends. This display cap never limits the tasks tracked by `subagent_wait`. FleetView also applies its own shared snapshot limits, so other extensions' cards may affect visibility. Only this adapter's registered records are removed on shutdown/reload. Display errors appear in `health().display.lastError` and do not change waiting or task control.

The basic card reports lifecycle state, not granular progress. Structured checkpoints are not implemented yet. No stop/steer/resume controls are added for external jobs.

## Health API

`piInteropHealth()`, exported from the extension entrypoint, returns the installed adapter's snapshot: the current session identity (when active), capability state, provider registration state, active-task count, current poll mode, and bounded last-success/error metadata. `createBackgroundTasksAdapter(...).health()` exposes the same snapshot for a directly constructed adapter.

This is a local inspection API only; it does not add a Pi model-facing tool or control background tasks. Construct at most one adapter per process — the `pi-subagents` registry keys providers by name, so a second instance would displace the installed one.

## Install locally

```bash
npm install
npm run check
pi install /absolute/path/to/pi-interop
```

Run `/reload` in an existing Pi session after installation.

## Verification

Start a background task, then call `subagent_wait` without a run ID. The wait should include a provider item named `pi-background-tasks/<task-id>` and return when the task reaches a terminal state.

For a real, local no-model verification of the same path (run → provider projection + named external-run card → terminal removal + retained completion summary), use:

```bash
npm run test:e2e:no-model
```

It requires local `pi-background-tasks` and `pi` installations, and runs from a clone of this repository rather than from the published package, which ships only the adapter sources. The script launches a temporary offline Pi RPC session and runs only a short local Node process; it does not contact a model provider.

This E2E checks the public cache consumed by FleetView, not terminal rendering. For visual acceptance, run a named background task in Pi, open `/subagents-fleet`, and inspect its external-job details while running and after completion.

## Design rule

Adapters are added only where both owning plugins expose versioned public integration interfaces. `pi-interop` does not scrape rendered text, import internal files, or infer user intent.
