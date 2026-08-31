import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshotBackgroundWork } from "pi-subagents/background-work";
import { registerExternalRun, snapshotExternalRuns, unregisterExternalRun } from "pi-subagents/external-runs";
import { createBackgroundTasksAdapter } from "../src/background-tasks-adapter.ts";
import {
  BACKGROUND_TASK_REQUEST_CHANNEL,
  BACKGROUND_TASK_RESPONSE_CHANNEL,
  BACKGROUND_TASK_RESPONSE_SCHEMA,
  BACKGROUND_TASK_TERMINAL_CHANNEL,
  BACKGROUND_TASK_TERMINAL_SCHEMA,
  type EventBusLike,
} from "../src/contracts.ts";

class FakeEventBus implements EventBusLike {
  readonly emitted: Array<{ channel: string; payload: unknown }> = [];
  readonly #listeners = new Map<string, Set<(payload: unknown) => void>>();

  on(channel: string, handler: (payload: unknown) => void): () => void {
    const listeners = this.#listeners.get(channel) ?? new Set();
    listeners.add(handler);
    this.#listeners.set(channel, listeners);
    return () => listeners.delete(handler);
  }

  emit(channel: string, payload: unknown): void {
    this.emitted.push({ channel, payload });
    for (const listener of this.#listeners.get(channel) ?? []) listener(payload);
  }

  lastRequest(): { request_id: string; operation: string } {
    const request = [...this.emitted].reverse().find((event) => event.channel === BACKGROUND_TASK_REQUEST_CHANNEL)?.payload;
    if (!request || typeof request !== "object" || !("request_id" in request)) throw new Error("No request emitted");
    return request as { request_id: string; operation: string };
  }
}

function completeHandshake(events: FakeEventBus): void {
  const request = events.lastRequest();
  expect(request.operation).toBe("capabilities");
  events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
    schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
    request_id: request.request_id,
    operation: "capabilities",
    ok: true,
    result: { api_version: 1, status: true },
  });
}

const controllers: Array<{ dispose(): void }> = [];

afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.dispose());
  vi.useRealTimers();
});

describe("background tasks adapter", () => {
  function displayFixture() {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const events = new FakeEventBus();
    const adapter = createBackgroundTasksAdapter(events);
    controllers.push(adapter);
    adapter.startSession("display-session");
    completeHandshake(events);
    const status = (tasks: unknown[]) => {
      adapter.refresh();
      events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
        schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA, request_id: events.lastRequest().request_id,
        operation: "status", ok: true, result: { tasks },
      });
    };
    const terminal = (task: unknown) => events.emit(BACKGROUND_TASK_TERMINAL_CHANNEL, {
      schema_version: BACKGROUND_TASK_TERMINAL_SCHEMA, task,
    });
    return { adapter, events, status, terminal, cards: () => snapshotExternalRuns("display-session") };
  }

  it("publishes named, session-scoped cards without exposing raw commands or logs", () => {
    const f = displayFixture();
    f.status([{ id: "build", status: "running", name: "Build app", startTime: 90_000,
      outputPath: "/tmp/build.output", command: "SECRET COMMAND", rawLog: "SECRET LOG" }]);
    expect(f.cards()).toEqual([{
      id: "pi-background-tasks/build", source: "pi-background-tasks", sessionId: "display-session",
      label: "Build app", state: "running", startedAt: 90_000, updatedAt: 100_000,
      currentAction: "Running", preview: "Running", transcriptPath: "/tmp/build.output",
    }]);
    expect(snapshotExternalRuns("another-session")).toEqual([]);
    vi.setSystemTime(101_000);
    f.status([{ id: "build", status: "running", name: "Build app", startTime: 90_000, outputPath: "/tmp/build.output" }]);
    expect(f.cards()[0].updatedAt).toBe(100_000);
  });

  it.each(["completed", "failed", "killed"])("retains %s summaries while removing work from wait", (state) => {
    const f = displayFixture();
    f.status([{ id: "build", status: "running", name: "Build app", startTime: 90_000 }]);
    f.terminal({ id: "build", status: state, endTime: 101_000, exitCode: state === "completed" ? 0 : 1,
      ...(state === "failed" ? { error: "Compilation failed" } : {}),
      ...(state === "killed" ? { signal: "SIGTERM" } : {}) });
    expect(snapshotBackgroundWork("display-session").items).toEqual([]);
    expect(f.cards()[0]).toMatchObject({ label: "Build app", startedAt: 90_000, endedAt: 101_000,
      state: state === "killed" ? "stopped" : state });
    expect(f.cards()[0].preview).toContain("exit code");
    if (state === "failed") expect(f.cards()[0].preview).toContain("Compilation failed");
    if (state === "killed") expect(f.cards()[0].preview).toContain("SIGTERM");
    f.status([{ id: "build", status: "running" }]);
    expect(f.cards()[0].state).toBe(state === "killed" ? "stopped" : state);
  });

  it("tolerates invalid optional metadata and ignores non-terminal terminal-channel frames", () => {
    const f = displayFixture();
    f.status([{ id: "build", status: "running", name: 123, startTime: -1, error: {}, outputPath: null }]);
    expect(f.cards()[0]).toMatchObject({ label: "Background task build", startedAt: 100_000 });
    f.terminal({ id: "build", status: "running" });
    expect(snapshotBackgroundWork("display-session").items).toHaveLength(1);
  });

  it("sanitizes and bounds display fields and deduplicates unchanged polls", () => {
    const f = displayFixture();
    const task = { id: "build", status: "running", name: "\u001b[31mBuild\u001b[0m" + "x".repeat(400) };
    f.status([task]);
    expect(f.cards()[0].label).not.toContain("\u001b");
    expect(f.cards()[0].label.length).toBeLessThanOrEqual(160);
    vi.setSystemTime(101_000);
    f.status([task]);
    expect(f.cards()[0].updatedAt).toBe(100_000);
  });

  it("bounds retained cards, prioritizes active work, and cleans only its own session records", () => {
    const f = displayFixture();
    registerExternalRun({ id: "other", sessionId: "other-session", source: "other", label: "Other", state: "running", startedAt: 0 });
    try {
      f.status([
        { id: "active", status: "running", startTime: 1 },
        ...Array.from({ length: 30 }, (_, i) => ({ id: `done-${i}`, status: "completed", startTime: 2, endTime: 10 + i })),
      ]);
      expect(f.cards()).toHaveLength(20);
      expect(f.cards()[0].id).toBe("pi-background-tasks/active");
      expect(f.cards().some((run) => run.id === "pi-background-tasks/done-0")).toBe(false);
      f.adapter.startSession("next-session");
      expect(f.cards()).toEqual([]);
      expect(snapshotExternalRuns("other-session")).toHaveLength(1);
    } finally { unregisterExternalRun("other-session", "other"); }
  });

  it("isolates display registry failures from liveness and preserves other owners", () => {
    const f = displayFixture();
    for (let i = 0; i < 100; i++) registerExternalRun({ id: `other-${i}`, sessionId: "other-session",
      source: "other", label: "Other", state: "running", startedAt: 0 });
    try {
      expect(() => f.status([{ id: "build", status: "running" }])).not.toThrow();
      expect(snapshotBackgroundWork("display-session").items).toHaveLength(1);
      expect(f.adapter.health().display.lastError).toContain("waiting is unaffected");
      f.terminal({ id: "build", status: "completed" });
      expect(snapshotBackgroundWork("display-session").items).toEqual([]);
    } finally {
      for (let i = 0; i < 100; i++) unregisterExternalRun("other-session", `other-${i}`);
    }
  });

  it("does not overwrite or remove another producer's colliding display identity", () => {
    const f = displayFixture();
    registerExternalRun({ id: "pi-background-tasks/build", sessionId: "display-session",
      source: "other", label: "Other owner", state: "running", startedAt: 1 });
    try {
      f.status([{ id: "build", status: "running" }]);
      expect(f.adapter.health().display.lastError).toBeDefined();
      f.adapter.dispose();
      expect(f.cards()[0]).toMatchObject({ source: "other", label: "Other owner" });
    } finally { unregisterExternalRun("display-session", "pi-background-tasks/build"); }
  });

  it("keeps a duplicate terminal event from changing the completion time", () => {
    const f = displayFixture();
    f.terminal({ id: "quick", status: "completed" });
    const first = f.cards()[0];
    vi.setSystemTime(102_000);
    f.terminal({ id: "quick", status: "completed" });
    expect(f.cards()[0]).toEqual(first);
  });

  it("projects running tasks into the current pi-subagents session", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => "status-1" });
    controllers.push(adapter);
    adapter.startSession("session-a");
    completeHandshake(events);

    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: events.lastRequest().request_id,
      operation: "status",
      ok: true,
      result: {
        tasks: [
          { id: "running-task", status: "running" },
          { id: "finished-task", status: "completed" },
        ],
      },
    });

    expect(snapshotBackgroundWork("session-a").items).toEqual([
      { provider: "pi-background-tasks", id: "running-task", sessionId: "session-a" },
    ]);
    expect(snapshotBackgroundWork("another-session").items).toEqual([]);
  });

  it("removes terminal tasks synchronously on the official wake channel", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => "status-2" });
    controllers.push(adapter);
    adapter.startSession("session-b");
    completeHandshake(events);
    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: events.lastRequest().request_id,
      operation: "status",
      ok: true,
      result: { tasks: [{ id: "task-1", status: "running" }] },
    });

    events.emit(BACKGROUND_TASK_TERMINAL_CHANNEL, {
      schema_version: BACKGROUND_TASK_TERMINAL_SCHEMA,
      task: { id: "task-1", status: "completed" },
    });

    expect(snapshotBackgroundWork("session-b").items).toEqual([]);
  });

  it("ignores a late response from the previous session generation", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `status-${++request}` });
    controllers.push(adapter);
    adapter.startSession("old-session");
    const oldRequest = events.lastRequest().request_id;
    adapter.startSession("new-session");
    completeHandshake(events);

    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: oldRequest,
      operation: "status",
      ok: true,
      result: { tasks: [{ id: "stale-task", status: "running" }] },
    });

    expect(snapshotBackgroundWork("new-session").items).toEqual([]);
  });

  it("coalesces status refreshes while one request is in flight", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => "coalesced" });
    controllers.push(adapter);
    adapter.startSession("session-c");
    completeHandshake(events);
    adapter.refresh();
    adapter.refresh();

    expect(events.emitted.filter((event) => event.channel === BACKGROUND_TASK_REQUEST_CHANNEL)).toHaveLength(2);
  });

  it("fails closed until the official API v1 status capability is confirmed", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => "capabilities-1" });
    controllers.push(adapter);
    adapter.startSession("session-d");

    expect(adapter.health()).toMatchObject({
      sessionId: "session-d",
      capabilityState: "pending",
      providerRegistered: false,
      activeTaskCount: 0,
    });

    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: events.lastRequest().request_id,
      operation: "capabilities",
      ok: true,
      result: { api_version: 1, status: false },
    });

    expect(adapter.health()).toMatchObject({
      capabilityState: "unavailable",
      providerRegistered: false,
      lastError: "background-tasks API v1 status capability unavailable",
    });
    expect(snapshotBackgroundWork("session-d").items).toEqual([]);
  });

  it("reports healthy provider state after a compatible handshake", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => "capabilities-2" });
    controllers.push(adapter);
    adapter.startSession("session-e");
    completeHandshake(events);

    expect(adapter.health()).toMatchObject({
      sessionId: "session-e",
      capabilityState: "ready",
      providerRegistered: true,
      activeTaskCount: 0,
    });
  });

  it("drops to an idle heartbeat with no active work and speeds up when work appears", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `poll-${++request}` });
    controllers.push(adapter);
    adapter.startSession("session-f");
    completeHandshake(events);

    const respondStatus = (tasks: Array<{ id: string; status: string }>): void => {
      events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
        schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
        request_id: events.lastRequest().request_id,
        operation: "status",
        ok: true,
        result: { tasks },
      });
    };

    respondStatus([]);
    expect(adapter.health()).toMatchObject({ pollMode: "idle", activeTaskCount: 0 });

    const idleBaseline = events.emitted.length;
    vi.advanceTimersByTime(5_000);
    expect(events.emitted.length).toBe(idleBaseline);

    adapter.refresh();
    respondStatus([{ id: "task-1", status: "running" }]);
    expect(adapter.health()).toMatchObject({ pollMode: "active", activeTaskCount: 1 });
  });

  it("does not resurrect a task whose terminal frame already arrived", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `stale-${++request}` });
    controllers.push(adapter);
    adapter.startSession("session-g");
    completeHandshake(events);

    const inFlight = events.lastRequest().request_id;
    events.emit(BACKGROUND_TASK_TERMINAL_CHANNEL, {
      schema_version: BACKGROUND_TASK_TERMINAL_SCHEMA,
      task: { id: "task-1", status: "completed" },
    });
    // The service captured this snapshot before the task finished.
    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: inFlight,
      operation: "status",
      ok: true,
      result: { tasks: [{ id: "task-1", status: "running" }] },
    });

    expect(snapshotBackgroundWork("session-g").items).toEqual([]);
  });

  it("keeps retrying after a transient capabilities rejection", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `cap-${++request}` });
    controllers.push(adapter);
    adapter.startSession("session-h");

    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: events.lastRequest().request_id,
      operation: "capabilities",
      ok: false,
      error: "pi-background-tasks EventBus service is unavailable before session_start",
    });
    expect(adapter.health()).toMatchObject({ capabilityState: "pending", pollMode: "active" });

    // The active poll re-sends the handshake with a fresh request id.
    vi.advanceTimersByTime(1_000);
    completeHandshake(events);
    expect(adapter.health()).toMatchObject({ capabilityState: "ready", providerRegistered: true });
  });

  it("gives up on the handshake instead of polling an incompatible service forever", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `giveup-${++request}` });
    controllers.push(adapter);
    adapter.startSession("session-i");

    // Nothing ever answers; each attempt is only retried after the timeout.
    for (let attempt = 0; attempt < 40; attempt += 1) vi.advanceTimersByTime(5_000);

    const health = adapter.health();
    expect(health.capabilityState).toBe("unavailable");
    expect(health.pollMode).toBe("off");
    const requests = events.emitted.filter((event) => event.channel === BACKGROUND_TASK_REQUEST_CHANNEL);
    expect(requests).toHaveLength(10);
  });

  it("keeps unconfirmed work projected instead of failing the whole subagent_wait", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `hold-${++request}` });
    controllers.push(adapter);
    adapter.startSession("session-j");
    completeHandshake(events);
    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: events.lastRequest().request_id,
      operation: "status",
      ok: true,
      result: { tasks: [{ id: "task-1", status: "running" }] },
    });

    // The service goes silent past the response timeout.
    vi.advanceTimersByTime(60_000);

    expect(() => snapshotBackgroundWork("session-j")).not.toThrow();
    expect(snapshotBackgroundWork("session-j").items).toEqual([
      { provider: "pi-background-tasks", id: "task-1", sessionId: "session-j" },
    ]);
    expect(adapter.health().lastError).toContain("status response timed out");
  });

  it("discovers an EventBus-started task from its run response while idle", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `discover-${++request}` });
    controllers.push(adapter);
    adapter.startSession("session-k");
    completeHandshake(events);
    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: events.lastRequest().request_id,
      operation: "status",
      ok: true,
      result: { tasks: [] },
    });
    expect(adapter.health().pollMode).toBe("idle");

    const idleRequest = events.lastRequest().request_id;
    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: "someone-elses-run",
      operation: "run",
      ok: true,
      result: { id: "task-1", status: "running" },
    });

    // The run response must trigger a fresh status request without waiting for
    // the idle heartbeat.
    expect(events.lastRequest().request_id).not.toBe(idleRequest);
    expect(events.lastRequest().operation).toBe("status");

    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: events.lastRequest().request_id,
      operation: "status",
      ok: true,
      result: { tasks: [{ id: "task-1", status: "running" }] },
    });
    expect(snapshotBackgroundWork("session-k").items).toEqual([
      { provider: "pi-background-tasks", id: "task-1", sessionId: "session-k" },
    ]);
  });

  it("re-polls when a run response races a status snapshot already in flight", () => {
    vi.useFakeTimers();
    const events = new FakeEventBus();
    let request = 0;
    const adapter = createBackgroundTasksAdapter(events, { requestId: () => `race-${++request}` });
    controllers.push(adapter);
    adapter.startSession("session-l");
    completeHandshake(events);

    // A status request is in flight; the task starts after it was captured.
    const inFlight = events.lastRequest().request_id;
    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: "run-during-status",
      operation: "run",
      ok: true,
      result: { id: "task-1", status: "running" },
    });
    expect(events.lastRequest().request_id).toBe(inFlight);

    events.emit(BACKGROUND_TASK_RESPONSE_CHANNEL, {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: inFlight,
      operation: "status",
      ok: true,
      result: { tasks: [] },
    });

    // The stale snapshot must not park the adapter on the idle heartbeat.
    expect(events.lastRequest().request_id).not.toBe(inFlight);
    expect(events.lastRequest().operation).toBe("status");
  });
});
