// Receives admin and booking HTTP requests, calls the scheduling service, and sends responses.

import express, { Router } from "express";
import type { TokenProvider } from "../domain/auth";
import type { SchedulingService } from "../domain/scheduling";
import { UnsupportedMediaTypeError } from "../domain/errors";
import { authenticate } from "./authenticate";

export function schedulingRoutes(service: SchedulingService, tokens: TokenProvider): Router {
  const router = Router();
  const json = [
    (request: express.Request, _response: express.Response, next: express.NextFunction) => {
      if (!request.is("application/json")) throw new UnsupportedMediaTypeError();
      next();
    }, express.json({ limit: "8kb" }),
  ];
  router.use(["/admin", "/bookings"], authenticate(tokens), (_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });
  router.post("/admin/instructors", ...json, async (request, response) => {
    response.status(201).json(await service.createInstructor(response.locals.caller, request.body, request.get("Idempotency-Key")));
  });
  router.post("/admin/lesson-slots", ...json, async (request, response) => {
    response.status(201).json(await service.publishSlot(response.locals.caller, request.body, request.get("Idempotency-Key")));
  });
  router.post("/bookings", ...json, async (request, response) => {
    response.status(201).json(await service.book(response.locals.caller, request.body, request.get("Idempotency-Key")));
  });
  router.get("/bookings", async (request, response) => {
    response.status(200).json({ items: await service.listOwn(response.locals.caller, {
      includeInstructorName: request.query.includeInstructorName,
    }) });
  });
  router.delete("/bookings/:bookingId", async (request, response) => {
    await service.cancel(response.locals.caller, request.params.bookingId);
    response.status(204).end();
  });
  return router;
}
