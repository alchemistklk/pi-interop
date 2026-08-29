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
}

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
  const tasks = value.result.tasks.filter(isBackgroundTaskSnapshot);
  if (tasks.length !== value.result.tasks.length) return undefined;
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

export function parseTerminalEvent(value: unknown): BackgroundTaskTerminalEvent | undefined {
  if (!isRecord(value) || value.schema_version !== BACKGROUND_TASK_TERMINAL_SCHEMA) return undefined;
  if (!isBackgroundTaskSnapshot(value.task)) return undefined;
  return { schema_version: BACKGROUND_TASK_TERMINAL_SCHEMA, task: value.task };
}

function isBackgroundTaskSnapshot(value: unknown): value is BackgroundTaskSnapshot {
  return isRecord(value) && typeof value.id === "string" && value.id.length > 0
    && typeof value.status === "string" && value.status.length > 0;
}
