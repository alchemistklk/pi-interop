# Changelog

## Unreleased

- Project background tasks into FleetView through external-runs v2, with names,
  lifecycle state, timestamps, output references, and final/failure summaries.
- Retain at most 20 display records, prioritize active work, and clean up owned
  records at session shutdown without changing task control or wait behavior.
- Isolate display failures in health diagnostics and validate display records in
  the real no-model E2E. Structured checkpoint progress remains a future addition.

## 0.1.0 - 2026-08-29

- Add the `pi-background-tasks` EventBus v1 to `pi-subagents` Background Work Provider adapter.
- Require a compatible API v1 `capabilities` response before registering projected work, retry a
  transient rejection, and abandon an incompatible service after a bounded number of attempts.
- Poll `status` once per second only while tracking active work or completing the handshake, and
  fall back to a 30-second idle heartbeat, so an idle session does not grow the owning service's
  retained request-id set.
- Discover an EventBus-started task from its `run` response frame, and re-poll when that response
  races a status snapshot already in flight, so discovery never waits on the idle heartbeat.
- Keep unconfirmed work projected instead of throwing out of `reconcile`, which would have failed
  the entire `subagent_wait` call including unrelated subagent runs.
- Ignore a status snapshot captured before a task's already-observed terminal frame, so a finished
  task is not resurrected into the projection.
- Treat any non-terminal task status as active, so a future upstream status is not silently dropped.
- Expose a read-only adapter health snapshot through `piInteropHealth()` for local diagnostics.
- Stay disabled instead of raising an extension error when Pi exposes no session identity.
- Declare `pi-subagents` as a peer dependency so a protocol-incompatible installation is reported
  by the package manager instead of failing at provider registration.
