# pi-interop

Protocol adapters that connect Pi extensions through their official integration surfaces.

`pi-interop` does not add another orchestrator, model tool, workflow engine, or prompt layer. It keeps execution and persistence with the extensions that already own them, then adapts their public lifecycle data at stable seams.

## Current adapter

### `pi-background-tasks` → `pi-subagents`

The first adapter connects:

- `pi-background-tasks` EventBus v1 (`request`, `response`, and `terminal` channels)
- `pi-subagents` Background Work Provider

After both owning extensions and `pi-interop` are loaded, `subagent_wait` includes running `pi-background-tasks` jobs from the same Pi session. It wakes on the background task terminal channel and confirms completion from the provider snapshot.

The adapter:

- adds no model-facing tools;
- does not start, stop, resume, or persist background tasks;
- does not duplicate task output or metadata;
- scopes projected work to Pi's canonical current-session identity;
- fails closed if a previously observed active task can no longer be reconciled;
- unregisters on session shutdown and re-registers on the next session start.

Before registering the provider, the adapter requests the background-tasks `capabilities` frame and requires API v1 with `status: true`. An incompatible or unavailable service is not projected into `subagent_wait`.

## Health API

`createBackgroundTasksAdapter(...).health()` returns the current session identity (when active), capability state, provider registration state, active-task count, and bounded last-success/error metadata. This is a local inspection API only; it does not add a Pi model-facing tool or control background tasks.

## Install locally

```bash
npm install
npm run check
pi install /absolute/path/to/pi-interop
```

Run `/reload` in an existing Pi session after installation.

## Verification

Start a background task, then call `subagent_wait` without a run ID. The wait should include a provider item named `pi-background-tasks/<task-id>` and return when the task reaches a terminal state.

For a real, local no-model verification of the same path (run → provider projection → terminal removal), use:

```bash
npm run test:e2e:no-model
```

It requires local `pi-background-tasks` and `pi` installations. The script launches a temporary offline Pi RPC session and runs only a short local Node process; it does not contact a model provider.

## Design rule

Adapters are added only where both owning plugins expose versioned public integration interfaces. `pi-interop` does not scrape rendered text, import internal files, or infer user intent.
