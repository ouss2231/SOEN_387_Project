// Assigns safe request IDs, returns them in headers, and logs request results without bodies, tokens, or query strings.

import type { RequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { requestContext, validCorrelationId, type Logger } from "../observability/logging";

export function requestLogging(log: Logger): RequestHandler {
  return (request, response, next) => {
    const supplied = request.get("X-Request-ID");
    const correlationId = validCorrelationId(supplied) ? supplied : randomUUID();
    const started = performance.now();
    response.set("X-Request-ID", correlationId);
    response.locals.correlationId = correlationId;
    requestContext.run({ correlationId }, () => {
      log("info", "request_started", { method: request.method });
      let completed = false;
      const finish = (aborted: boolean) => {
        if (completed) return;
        completed = true;
        // Log only code-defined route templates, never user-controlled URLs or credentials.
        const route = typeof request.route?.path === "string" ? `${request.baseUrl}${request.route.path}` : "unmatched";
        requestContext.run({ correlationId }, () => log(aborted || response.statusCode >= 500 ? "error" : "info", aborted ? "request_aborted" : "request_completed", {
          correlationId, method: request.method, route, status: response.statusCode,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
        }));
      };
      response.once("finish", () => finish(false));
      response.once("close", () => finish(!response.writableFinished));
      next();
    });
  };
}
