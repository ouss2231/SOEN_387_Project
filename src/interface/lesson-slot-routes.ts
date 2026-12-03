// Receives availability HTTP requests, passes their filters to the service, and returns lesson slots.

import { Router } from "express";
import type { LessonSlotService } from "../domain/lesson-slots";

export function lessonSlotRoutes(service: LessonSlotService): Router {
  const router = Router();

  router.get("/lesson-slots", async (request, response) => {
    const items = await service.listAvailable({
      date: request.query.date,
      instructorId: request.query.instructorId,
      includeInstructorName: request.query.includeInstructorName,
    });
    response.status(200).json({ items });
  });

  return router;
}
