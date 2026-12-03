// Runs scheduling SQL, row locks, and transactions so related database changes succeed or fail together.

import type { Pool, PoolClient } from "pg";
import type { Role } from "../domain/auth";
import type { Booking, OwnedBooking, SchedulingStore, SchedulingTransaction, Slot } from "../domain/scheduling";
import { ConflictError, DataUnavailableError } from "../domain/errors";
import { currentCorrelationId } from "../observability/logging";

interface SlotRow { id: string; instructor_id: string; starts_at: Date; ends_at: Date; status: Slot["status"] }
interface BookingRow { id: string; learner_id: string; slot_id: string; status: Booking["status"]; created_at: Date; cancelled_at: Date | null }
function slot(row: SlotRow): Slot {
  return { slotId: row.id, instructorId: row.instructor_id, startsAt: row.starts_at.toISOString(), endsAt: row.ends_at.toISOString(), status: row.status };
}
function booking(row: BookingRow): Booking {
  return { bookingId: row.id, slotId: row.slot_id, status: row.status, createdAt: row.created_at.toISOString(), cancelledAt: row.cancelled_at?.toISOString() ?? null };
}

class PostgresSchedulingTransaction implements SchedulingTransaction {
  constructor(private readonly client: PoolClient) {}
  async getUser(id: string) {
    const { rows } = await this.client.query<{ id: string; email: string; role: Role }>("SELECT id, email, role FROM users WHERE id = $1 FOR SHARE", [id]);
    return rows[0] ? { userId: rows[0].id, email: rows[0].email, role: rows[0].role } : null;
  }
  async getInstructor(id: string) {
    const { rows } = await this.client.query("SELECT id, name FROM instructors WHERE id = $1 FOR KEY SHARE", [id]);
    return rows[0] ? { instructorId: rows[0].id as string, name: rows[0].name as string } : null;
  }
  async insertInstructor(name: string) {
    const { rows } = await this.client.query("INSERT INTO instructors (name) VALUES ($1) RETURNING id, name", [name]);
    return { instructorId: rows[0].id as string, name: rows[0].name as string };
  }
  async insertSlot(input: Omit<Slot, "slotId" | "status">) {
    const { rows } = await this.client.query<SlotRow>("INSERT INTO lesson_slots (instructor_id, starts_at, ends_at) VALUES ($1, $2, $3) RETURNING *", [input.instructorId, input.startsAt, input.endsAt]);
    return slot(rows[0]);
  }
  async lockSlot(id: string) {
    const { rows } = await this.client.query<SlotRow>("SELECT * FROM lesson_slots WHERE id = $1 FOR UPDATE", [id]);
    return rows[0] ? slot(rows[0]) : null;
  }
  async findBooking(id: string, lock: boolean): Promise<OwnedBooking | null> {
    const { rows } = await this.client.query<BookingRow>(`SELECT * FROM bookings WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
    return rows[0] ? { ...booking(rows[0]), learnerId: rows[0].learner_id } : null;
  }
  async hasActiveBooking(slotId: string) {
    const { rows } = await this.client.query("SELECT EXISTS (SELECT 1 FROM bookings WHERE slot_id = $1 AND status = 'CONFIRMED') AS found", [slotId]);
    return rows[0].found as boolean;
  }
  async insertBooking(learnerId: string, slotId: string) {
    const { rows } = await this.client.query<BookingRow>("INSERT INTO bookings (learner_id, slot_id) VALUES ($1, $2) RETURNING *", [learnerId, slotId]);
    return booking(rows[0]);
  }
  async setSlotStatus(slotId: string, status: Slot["status"]) {
    await this.client.query("UPDATE lesson_slots SET status = $2 WHERE id = $1", [slotId, status]);
  }
  async cancelBooking(id: string) {
    // clock_timestamp advances even if the transaction waited for another booking.
    await this.client.query("UPDATE bookings SET status = 'CANCELLED', cancelled_at = clock_timestamp() WHERE id = $1", [id]);
  }
  async listBookings(learnerId: string, includeInstructorName: boolean) {
    const { rows } = await this.client.query<BookingRow & { instructor_name: string }>(`
      SELECT b.*, i.name AS instructor_name FROM bookings b
      JOIN lesson_slots s ON s.id = b.slot_id
      JOIN instructors i ON i.id = s.instructor_id
      WHERE b.learner_id = $1 ORDER BY b.created_at, b.id
    `, [learnerId]);
    return rows.map((row) => ({ ...booking(row), ...(includeInstructorName ? { instructorName: row.instructor_name } : {}) }));
  }
  async claimRequest(userId: string, operation: string, key: string, hash: string) {
    // A concurrent insert of this same primary key waits for the first transaction.
    const inserted = await this.client.query(`
      INSERT INTO idempotency_keys (user_id, operation, key, request_hash) VALUES ($1, $2, $3, $4)
      ON CONFLICT (user_id, operation, key) DO NOTHING
    `, [userId, operation, key, hash]);
    const { rows } = await this.client.query(`
      SELECT request_hash, response_body FROM idempotency_keys
      WHERE user_id = $1 AND operation = $2 AND key = $3 FOR UPDATE
    `, [userId, operation, key]);
    return { isNew: inserted.rowCount === 1, requestHash: rows[0].request_hash as string, response: rows[0].response_body as unknown };
  }
  async completeRequest(userId: string, operation: string, key: string, response: unknown) {
    await this.client.query("UPDATE idempotency_keys SET response_body = $4::jsonb WHERE user_id = $1 AND operation = $2 AND key = $3", [userId, operation, key, JSON.stringify(response)]);
  }
  async recordEvent(value: Booking, learnerId: string, kind: "BOOKING_CONFIRMED" | "BOOKING_CANCELLED") {
    await this.client.query("INSERT INTO outbox_events (booking_id, kind, payload) VALUES ($1, $2, $3::jsonb)", [value.bookingId, kind, JSON.stringify({ bookingId: value.bookingId, slotId: value.slotId, learnerId, correlationId: currentCorrelationId() })]);
  }
}

export class PostgresSchedulingStore implements SchedulingStore {
  constructor(private readonly pool: Pool) {}
  async transaction<T>(work: (tx: SchedulingTransaction) => Promise<T>): Promise<T> {
    let client: PoolClient;
    try { client = await this.pool.connect(); }
    catch (error) { throw new DataUnavailableError(error, "Scheduling is temporarily unavailable."); }
    let discard = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '5s'");
      const result = await work(new PostgresSchedulingTransaction(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      const failure = error as { code?: string; constraint?: string };
      if (failure.code === "23505" && failure.constraint === "one_active_booking_per_slot") {
        throw new ConflictError("SLOT_BOOKED", "This lesson slot is already booked.");
      }
      if (failure.code === "23P01") throw new ConflictError("SLOT_OVERLAP", "This instructor already has an overlapping slot.");
      if (failure.code?.startsWith("08") || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "57P01", "57P02", "57P03", "55P03", "57014", "40P01", "40001"].includes(failure.code ?? "")) {
        throw new DataUnavailableError(error, "Scheduling is temporarily unavailable.");
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
}
