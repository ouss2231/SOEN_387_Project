// Reads available lesson slots from PostgreSQL, applies filters, and optionally includes instructor names.

import type { Pool } from "pg";
import type { AvailableSlotQuery, LessonSlot, LessonSlotRepository } from "../domain/lesson-slots";
import { DataUnavailableError } from "../domain/errors";

interface SlotRow {
  id: string;
  instructor_id: string;
  instructor_name: string;
  starts_at: Date;
  ends_at: Date;
}

export class PostgresLessonSlotRepository implements LessonSlotRepository {
  constructor(private readonly database: Pool) {}

  async findAvailable(query: AvailableSlotQuery): Promise<LessonSlot[]> {
    let rows: SlotRow[];
    try {
      const result = await this.database.query<SlotRow>(`
        SELECT s.id, s.instructor_id, i.name AS instructor_name, s.starts_at, s.ends_at
        FROM lesson_slots s
        JOIN instructors i ON i.id = s.instructor_id
        WHERE s.status = 'AVAILABLE'
          AND s.starts_at > $3::timestamptz
          AND ($1::date IS NULL OR (
            s.starts_at >= ($1::date::timestamp AT TIME ZONE 'UTC')
            AND s.starts_at < (($1::date + 1)::timestamp AT TIME ZONE 'UTC')
          ))
          AND ($2::uuid IS NULL OR s.instructor_id = $2::uuid)
          AND NOT EXISTS (
            SELECT 1 FROM bookings b WHERE b.slot_id = s.id AND b.status = 'CONFIRMED'
          )
        ORDER BY s.starts_at, s.id
      `, [query.date ?? null, query.instructorId ?? null, query.availableAfter]);
      rows = result.rows;
    } catch (error) {
      throw new DataUnavailableError(error);
    }

    return rows.map((row) => ({
      slotId: row.id,
      instructorId: row.instructor_id,
      ...(query.includeInstructorName ? { instructorName: row.instructor_name } : {}),
      startsAt: row.starts_at.toISOString(),
      endsAt: row.ends_at.toISOString(),
      status: "AVAILABLE",
    }));
  }
}
