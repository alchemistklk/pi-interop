export const BACKGROUND_TASK_REQUEST_CHANNEL = "pi-background-tasks:request:v1";
export const BACKGROUND_TASK_RESPONSE_CHANNEL = "pi-background-tasks:response:v1";
export const BACKGROUND_TASK_TERMINAL_CHANNEL = "pi-background-tasks:terminal:v1";

export const BACKGROUND_TASK_REQUEST_SCHEMA = "pi-background-tasks.extension-request.v1";
export const BACKGROUND_TASK_RESPONSE_SCHEMA = "pi-background-tasks.extension-response.v1";
export const BACKGROUND_TASK_TERMINAL_SCHEMA = "pi-background-tasks.extension-terminal.v1";

export interface EventBusLike {
  on(channel: string, handler: (payload: unknown) => void): () => void;
  emit(channel: string, payload: unknown): void;
}

export interface BackgroundTaskSnapshot {
  id: string;
  status: string;
  name?: string;
  startTime?: number;
  endTime?: number;
  exitCode?: number;
  signal?: string;
  error?: string;
  outputPath?: string;
}

/**
 * Terminal statuses from the background-tasks task lifecycle. A task is treated
 * as active whenever its status is not in this set, so a future non-terminal
 * status is projected into subagent_wait instead of silently disappearing.
 */
export const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "killed"]);

export interface BackgroundTaskStatusResponse {
  schema_version: typeof BACKGROUND_TASK_RESPONSE_SCHEMA;
  request_id: string;
  operation: "status";
  ok: boolean;
  result?: { tasks: BackgroundTaskSnapshot[] };
  error?: string;
}

export interface BackgroundTaskCapabilities {
  api_version: 1;
  status: boolean;
}

export interface BackgroundTaskCapabilitiesResponse {
  schema_version: typeof BACKGROUND_TASK_RESPONSE_SCHEMA;
  request_id: string;
  operation: "capabilities";
  ok: boolean;
  result?: BackgroundTaskCapabilities;
  error?: string;
}

export interface BackgroundTaskTerminalEvent {
  schema_version: typeof BACKGROUND_TASK_TERMINAL_SCHEMA;
  task: BackgroundTaskSnapshot;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseStatusResponse(value: unknown): BackgroundTaskStatusResponse | undefined {
  if (!isRecord(value)) return undefined;
  if (value.schema_version !== BACKGROUND_TASK_RESPONSE_SCHEMA) return undefined;
  if (value.operation !== "status" || typeof value.request_id !== "string") return undefined;
  if (typeof value.ok !== "boolean") return undefined;
  if (!value.ok) {
    return {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: value.request_id,
      operation: "status",
      ok: false,
      ...(typeof value.error === "string" ? { error: value.error } : {}),
    };
  }
  if (!isRecord(value.result) || !Array.isArray(value.result.tasks)) return undefined;
  if (!value.result.tasks.every(isBackgroundTaskSnapshot)) return undefined;
  const tasks = value.result.tasks.map(displaySnapshot);
  return {
    schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
    request_id: value.request_id,
    operation: "status",
    ok: true,
    result: { tasks },
  };
}

export function parseCapabilitiesResponse(value: unknown): BackgroundTaskCapabilitiesResponse | undefined {
  if (!isRecord(value)) return undefined;
  if (value.schema_version !== BACKGROUND_TASK_RESPONSE_SCHEMA) return undefined;
  if (value.operation !== "capabilities" || typeof value.request_id !== "string") return undefined;
  if (typeof value.ok !== "boolean") return undefined;
  if (!value.ok) {
    return {
      schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
      request_id: value.request_id,
      operation: "capabilities",
      ok: false,
      ...(typeof value.error === "string" ? { error: value.error } : {}),
    };
  }
  if (!isRecord(value.result) || value.result.api_version !== 1 || typeof value.result.status !== "boolean") {
    return undefined;
  }
  return {
    schema_version: BACKGROUND_TASK_RESPONSE_SCHEMA,
    request_id: value.request_id,
    operation: "capabilities",
    ok: true,
    result: { api_version: 1, status: value.result.status },
  };
}

/**
 * A successful `run`/`kill` response means the task set just changed. Only
 * EventBus callers produce these frames; a task started through the
 * background-task tools is discovered through the extension's tool_result hook.
 */
export function isTaskMutationResponse(value: unknown): boolean {
  return isRecord(value)
    && value.schema_version === BACKGROUND_TASK_RESPONSE_SCHEMA
    && (value.operation === "run" || value.operation === "kill")
    && value.ok === true;
}

export function parseTerminalEvent(value: unknown): BackgroundTaskTerminalEvent | undefined {
  if (!isRecord(value) || value.schema_version !== BACKGROUND_TASK_TERMINAL_SCHEMA) return undefined;
  if (!isBackgroundTaskSnapshot(value.task)) return undefined;
  return { schema_version: BACKGROUND_TASK_TERMINAL_SCHEMA, task: displaySnapshot(value.task) };
}

// Optional display metadata must never invalidate an otherwise usable liveness
// frame. Whitelist it here; commands, raw logs and execution controls stay out.
function displaySnapshot(value: BackgroundTaskSnapshot): BackgroundTaskSnapshot {
  const result: BackgroundTaskSnapshot = { id: value.id, status: value.status };
  for (const key of ["name", "signal", "error", "outputPath"] as const) {
    if (typeof value[key] === "string" && value[key].trim()) result[key] = value[key].slice(0, 4096);
  }
  for (const key of ["startTime", "endTime"] as const) {
    const time = value[key];
    if (typeof time === "number" && Number.isSafeInteger(time) && time >= 0 && time <= 8_640_000_000_000_000) result[key] = time;
  }
  if (typeof value.exitCode === "number" && Number.isSafeInteger(value.exitCode)) result.exitCode = value.exitCode;
  return result;
}

function isBackgroundTaskSnapshot(value: unknown): value is BackgroundTaskSnapshot {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0
    && typeof value.status === "string" && value.status.length > 0;
}
