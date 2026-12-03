// Writes structured JSON logs and keeps a correlation ID attached to asynchronous request work.

import { AsyncLocalStorage } from "node:async_hooks";

export type LogSink = (entry: Record<string, unknown>) => void;
export type Logger = (level: "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
export const requestContext = new AsyncLocalStorage<{ correlationId: string }>();
export const jsonLog: LogSink = (entry) => console.log(JSON.stringify(entry));
export const validCorrelationId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

export function currentCorrelationId(): string | undefined {
  return requestContext.getStore()?.correlationId;
}

export function createLogger(service: string, sink: LogSink = jsonLog): Logger {
  return (level, event, fields = {}) => {
    const correlationId = currentCorrelationId();
    sink({ ...fields, timestamp: new Date().toISOString(), service, level, event,
      ...(correlationId ? { correlationId } : {}) });
  };
}

export function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "UNEXPECTED_ERROR";
}
