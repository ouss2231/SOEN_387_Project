// Configures Express routes, serves the testing page, and turns application errors into HTTP responses.

import express, { type ErrorRequestHandler } from "express";
import { resolve } from "node:path";
import contract from "./openapi.json";
import { ConflictError, DataUnavailableError, ForbiddenError, InvalidInputError, NotFoundError, UnauthenticatedError, UnsupportedMediaTypeError } from "./domain/errors";
import type { SchedulingService } from "./domain/scheduling";
import { schedulingRoutes } from "./interface/scheduling-routes";
import type { AuthService, TokenProvider } from "./domain/auth";
import { authRoutes } from "./interface/auth-routes";
import type { LessonSlotService } from "./domain/lesson-slots";
import { lessonSlotRoutes } from "./interface/lesson-slot-routes";
import type { ReadinessCheck } from "./domain/health";
import { createLogger, type LogSink } from "./observability/logging";
import { requestLogging } from "./interface/request-logging";

interface AppOperations { readiness: ReadinessCheck; log?: LogSink }

// Configure the HTTP interface. Opening a network port belongs in server.ts.
export function createApp(lessonSlotService: LessonSlotService, authService: AuthService, tokens: TokenProvider, scheduling: SchedulingService, operations: AppOperations) {
  const app = express();
  const log = createLogger("roadbook-api", operations.log);
  app.disable("x-powered-by");
  app.use(requestLogging(log));

  app.get("/health/live", (_request, response) => {
    response.set("Cache-Control", "no-store");
    response.status(200).json({ service: "roadbook", status: "ok" });
  });

  app.get("/health/ready", async (_request, response) => {
    response.set("Cache-Control", "no-store");
    try {
      await operations.readiness.check();
      response.status(200).json({ service: "roadbook", status: "ready" });
    } catch {
      log("warn", "readiness_failed", { code: "DEPENDENCIES_UNAVAILABLE" });
      response.status(503).json({ error: { code: "SERVICE_UNAVAILABLE", message: "The service is not ready to accept requests." } });
    }
  });

  app.get("/openapi.json", (_request, response) => {
    response.status(200).json(contract);
  });

  app.use(lessonSlotRoutes(lessonSlotService));
  app.use("/auth", authRoutes(authService, tokens));
  app.use(schedulingRoutes(scheduling, tokens));
  app.use(express.static(resolve(__dirname, "../public")));

  // Register this after the routes so known endpoints get a chance to respond.
  app.use((_request, response) => {
    response.status(404).json({
      error: { code: "NOT_FOUND", message: "This endpoint does not exist." },
    });
  });

  // Express recognizes error handlers by their four parameters.
  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    // Handle parser errors before logging: their objects may include the raw body.
    if (error?.type === "entity.parse.failed") {
      response.status(400).json({ error: { code: "INVALID_INPUT", message: "The request body must be valid JSON." } });
      return;
    }
    if (error?.type === "entity.too.large") {
      response.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "The request body is too large." } });
      return;
    }
    if (error instanceof UnsupportedMediaTypeError || error?.type === "charset.unsupported" || error?.type === "encoding.unsupported") {
      response.status(415).json({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the request as application/json." } });
      return;
    }
    if (error instanceof UnauthenticatedError) {
      response.set("WWW-Authenticate", "Bearer").status(401).json({
        error: { code: "UNAUTHENTICATED", message: error.message },
      });
      return;
    }
    if (error instanceof InvalidInputError) {
      response.status(400).json({
        error: { code: "INVALID_INPUT", message: error.message },
      });
      return;
    }
    if (error instanceof ForbiddenError || error instanceof NotFoundError || error instanceof ConflictError) {
      const status = error instanceof ForbiddenError ? 403 : error instanceof NotFoundError ? 404 : 409;
      const code = error instanceof ConflictError ? error.code : status === 403 ? "FORBIDDEN" : "NOT_FOUND";
      response.status(status).json({ error: { code, message: error.message } });
      return;
    }
    log("error", "request_failed", { code: error instanceof DataUnavailableError ? "SERVICE_UNAVAILABLE" : "INTERNAL_ERROR" });
    if (error instanceof DataUnavailableError) {
      response.status(503).json({
        error: { code: "SERVICE_UNAVAILABLE", message: error.message },
      });
      return;
    }
    response.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." },
    });
  };

  app.use(handleError);
  return app;
}
