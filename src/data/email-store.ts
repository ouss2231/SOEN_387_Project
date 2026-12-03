// Claims outbox events in short transactions and persists email content, retry schedules, and delivery results.

import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { EmailJob, EmailMessage, EmailStore } from "../domain/email-worker";
import { validCorrelationId } from "../observability/logging";

export interface EmailStoreOptions {
  from: string;
  providerScope: string;
  leaseMs: number;
  retryWindowMs: number;
  maxAttempts: number;
}
interface EventRow {
  id: string; booking_id: string; kind: string; attempts: number;
  delivery_body: EmailMessage | null; delivery_provider: string | null;
  first_attempt_at: Date | null; database_now: Date;
  payload: { correlationId?: unknown };
}

export class PostgresEmailStore implements EmailStore {
  constructor(private readonly pool: Pool, private readonly options: EmailStoreOptions) {}

  async claim(eventId?: string): Promise<EmailJob | null> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<EventRow>(`
        SELECT e.*, clock_timestamp() AS database_now FROM outbox_events e
        WHERE e.status = 'PENDING' AND e.available_at <= clock_timestamp()
          AND (e.lease_until IS NULL OR e.lease_until <= clock_timestamp())
          AND ($1::uuid IS NULL OR e.id = $1)
          -- A cancellation must not overtake its pending confirmation.
          AND (e.kind <> 'BOOKING_CANCELLED' OR NOT EXISTS (
            SELECT 1 FROM outbox_events earlier WHERE earlier.booking_id = e.booking_id
              AND earlier.kind = 'BOOKING_CONFIRMED' AND earlier.status = 'PENDING'
          ))
        ORDER BY e.created_at, e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED
      `, [eventId ?? null]);
      const row = rows[0];
      if (!row) { await client.query("COMMIT"); return null; }
      const firstAttempt = row.first_attempt_at ?? row.database_now;
      const deadline = new Date(firstAttempt.getTime() + this.options.retryWindowMs);
      let terminalReason: string | undefined;
      if (deadline <= row.database_now) terminalReason = "IDEMPOTENCY_WINDOW_EXPIRED";
      else if (row.attempts >= this.options.maxAttempts) terminalReason = "ATTEMPTS_EXHAUSTED";
      else if (row.delivery_provider && row.delivery_provider !== this.options.providerScope) terminalReason = "PROVIDER_CHANGED";

      let message = row.delivery_body;
      if (!message) {
        const details = await client.query<{ email: string; name: string; starts_at: Date; ends_at: Date }>(`
          SELECT u.email, i.name, s.starts_at, s.ends_at FROM bookings b
          JOIN users u ON u.id = b.learner_id JOIN lesson_slots s ON s.id = b.slot_id
          JOIN instructors i ON i.id = s.instructor_id WHERE b.id = $1
        `, [row.booking_id]);
        const detail = details.rows[0];
        if (!detail) throw new Error("Outbox booking no longer exists.");
        const action = row.kind === "BOOKING_CONFIRMED" ? "confirmed" : "cancelled";
        message = { from: this.options.from, to: [detail.email], subject: `RoadBook: lesson ${action}`,
          text: `Your driving lesson has been ${action}.\nInstructor: ${detail.name}\nStart: ${detail.starts_at.toISOString()}\nEnd: ${detail.ends_at.toISOString()}\nBooking: ${row.booking_id}\nTimes are shown in UTC.` };
      }
      const leaseToken = randomUUID();
      // Save the message before any HTTP call; retries survive restarts and config/name changes.
      const updated = await client.query<{ attempts: number }>(`
        UPDATE outbox_events SET delivery_body = $2::jsonb,
          delivery_provider = COALESCE(delivery_provider, $3),
          first_attempt_at = COALESCE(first_attempt_at, $4),
          attempts = attempts + $5, lease_token = $6,
          lease_until = clock_timestamp() + $7 * interval '1 millisecond'
        WHERE id = $1 RETURNING attempts
      `, [row.id, JSON.stringify(message), this.options.providerScope, firstAttempt,
        terminalReason ? 0 : 1, leaseToken, this.options.leaseMs]);
      await client.query("COMMIT");
      return { eventId: row.id, bookingId: row.booking_id, leaseToken,
        attempts: updated.rows[0].attempts, message, deadline, terminalReason,
        correlationId: validCorrelationId(row.payload.correlationId) ? row.payload.correlationId : row.id };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally { client.release(discard); }
  }

  async sent(job: EmailJob, providerMessageId: string): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE outbox_events SET status = 'SENT', provider_message_id = $3,
        sent_at = clock_timestamp(), last_error = NULL, lease_token = NULL, lease_until = NULL
      WHERE id = $1 AND lease_token = $2 AND status = 'PENDING'
    `, [job.eventId, job.leaseToken, providerMessageId]);
    return result.rowCount === 1;
  }

  async failed(job: EmailJob, reason: string, retryInMs: number | null): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE outbox_events SET status = $3, last_error = $4,
        available_at = clock_timestamp() + $5 * interval '1 millisecond',
        lease_token = NULL, lease_until = NULL
      WHERE id = $1 AND lease_token = $2 AND status = 'PENDING'
    `, [job.eventId, job.leaseToken, retryInMs === null ? "FAILED" : "PENDING", reason, retryInMs ?? 0]);
    return result.rowCount === 1;
  }
}
