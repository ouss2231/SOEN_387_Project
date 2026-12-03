// Defines availability data and validates filters before asking the repository for future unreserved slots.

import { InvalidInputError } from "./errors";
import { optionalBoolean } from "./query-options";

export interface LessonSlot {
  slotId: string;
  instructorId: string;
  instructorName?: string;
  startsAt: string;
  endsAt: string;
  status: "AVAILABLE";
}

export interface AvailableSlotQuery {
  date?: string;
  instructorId?: string;
  availableAfter: Date;
  includeInstructorName: boolean;
}

// This interface describes what the service needs, without importing SQL or pg.
export interface LessonSlotRepository {
  findAvailable(query: AvailableSlotQuery): Promise<LessonSlot[]>;
}

export class LessonSlotService {
  constructor(private readonly repository: LessonSlotRepository) {}

  async listAvailable(filters: { date?: unknown; instructorId?: unknown; includeInstructorName?: unknown }): Promise<LessonSlot[]> {
    let date: string | undefined;
    if (filters.date !== undefined) {
      if (typeof filters.date !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(filters.date)) {
        throw new InvalidInputError("date must be a real calendar date in YYYY-MM-DD format.");
      }
      const parsed = new Date(`${filters.date}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== filters.date) {
        throw new InvalidInputError("date must be a real calendar date in YYYY-MM-DD format.");
      }
      date = filters.date;
    }

    let instructorId: string | undefined;
    if (filters.instructorId !== undefined) {
      if (typeof filters.instructorId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(filters.instructorId)) {
        throw new InvalidInputError("instructorId must be a UUID.");
      }
      instructorId = filters.instructorId;
    }

    const includeInstructorName = optionalBoolean(filters.includeInstructorName, "includeInstructorName");
    return this.repository.findAvailable({ date, instructorId, availableAfter: new Date(), includeInstructorName });
  }
}
