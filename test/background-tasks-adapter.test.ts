import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshotBackgroundWork } from "pi-subagents/background-work";
import { createBackgroundTasksAdapter } from "../src/background-tasks-adapter.js";
import {
  BACKGROUND_TASK_REQUEST_CHANNEL,
  BACKGROUND_TASK_RESPONSE_CHANNEL,
  BACKGROUND_TASK_RESPONSE_SCHEMA,
  BACKGROUND_TASK_TERMINAL_CHANNEL,
  BACKGROUND_TASK_TERMINAL_SCHEMA,
  type EventBusLike,
} from "../src/contracts.js";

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
});
