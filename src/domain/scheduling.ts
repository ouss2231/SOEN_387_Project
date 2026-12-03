// Defines the business rules for admin publishing, booking, ownership, cancellation, and safe retries.

import { createHash } from "node:crypto";
import type { Caller, Role, UserProfile } from "./auth";
import { optionalBoolean } from "./query-options";
import { ConflictError, ForbiddenError, InvalidInputError, NotFoundError, UnauthenticatedError } from "./errors";

export interface Instructor { instructorId: string; name: string }
export interface Slot {
  slotId: string; instructorId: string; startsAt: string; endsAt: string;
  status: "AVAILABLE" | "BOOKED";
}
export interface Booking {
  instructorName?: string;
  bookingId: string; slotId: string; status: "CONFIRMED" | "CANCELLED";
  createdAt: string; cancelledAt: string | null;
}
export interface OwnedBooking extends Booking { learnerId: string }
export interface RequestRecord { isNew: boolean; requestHash: string; response: unknown }

export interface SchedulingTransaction {
  getUser(id: string): Promise<UserProfile | null>;
  getInstructor(id: string): Promise<Instructor | null>;
  insertInstructor(name: string): Promise<Instructor>;
  insertSlot(input: Omit<Slot, "slotId" | "status">): Promise<Slot>;
  lockSlot(id: string): Promise<Slot | null>;
  findBooking(id: string, lock: boolean): Promise<OwnedBooking | null>;
  hasActiveBooking(slotId: string): Promise<boolean>;
  insertBooking(learnerId: string, slotId: string): Promise<Booking>;
  setSlotStatus(slotId: string, status: Slot["status"]): Promise<void>;
  cancelBooking(id: string): Promise<void>;
  listBookings(learnerId: string, includeInstructorName: boolean): Promise<Booking[]>;
  claimRequest(userId: string, operation: string, key: string, hash: string): Promise<RequestRecord>;
  completeRequest(userId: string, operation: string, key: string, response: unknown): Promise<void>;
  recordEvent(booking: Booking, learnerId: string, kind: "BOOKING_CONFIRMED" | "BOOKING_CANCELLED"): Promise<void>;
}
export interface SchedulingStore {
  transaction<T>(work: (transaction: SchedulingTransaction) => Promise<T>): Promise<T>;
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new InvalidInputError("Identifiers must be UUIDs.");
  }
  return value.toLowerCase();
}
function body(input: unknown, fields: string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== fields.length || Object.keys(input).some((key) => !fields.includes(key))) {
    throw new InvalidInputError(`Provide exactly these fields: ${fields.join(", ")}.`);
  }
  return input as Record<string, unknown>;
}
function timestamp(value: unknown): string {
  if (typeof value !== "string" || value.length > 40 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new InvalidInputError("Times must be ISO timestamps with a timezone.");
  }
  const date = new Date(value);
  
  // Reject normalized impossible calendar dates before timezone conversion.
  const calendar = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || Number.isNaN(calendar.getTime()) ||
      calendar.toISOString().slice(0, 10) !== value.slice(0, 10) || value.startsWith("0000") ||
      Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59 ||
      (!value.endsWith("Z") && (Number(value.slice(-5, -3)) > 23 || Number(value.slice(-2)) > 59)) ||
      date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) {
    throw new InvalidInputError("Times must contain real calendar dates.");
  }
  return date.toISOString();
}

export class SchedulingService {
  constructor(private readonly store: SchedulingStore) {}

  private async asRole<T>(caller: Caller | undefined, role: Role, work: (tx: SchedulingTransaction, user: UserProfile) => Promise<T>) {
    if (!caller) throw new UnauthenticatedError();
    return this.store.transaction(async (tx) => {
      const user = await tx.getUser(caller.userId);
      if (!user || user.role !== caller.role) throw new UnauthenticatedError();
      if (user.role !== role) throw new ForbiddenError();
      return work(tx, user);
    });
  }

  private async idempotent<T>(tx: SchedulingTransaction, userId: string, operation: string, key: unknown, input: unknown, work: () => Promise<T>): Promise<T> {
    if (typeof key !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
      throw new InvalidInputError("Provide an Idempotency-Key of 1-128 letters, digits, dots, underscores, colons, or hyphens.");
    }
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const record = await tx.claimRequest(userId, operation, key, hash);
    if (record.requestHash !== hash) {
      throw new ConflictError("IDEMPOTENCY_KEY_REUSED", "This key was already used with different input.");
    }
    if (!record.isNew) {
      if (record.response === null) throw new Error("An incomplete committed idempotency record was found.");
      return record.response as T;
    }
    const response = await work();
    await tx.completeRequest(userId, operation, key, response);
    return response;
  }

  createInstructor(caller: Caller | undefined, input: unknown, key: unknown): Promise<Instructor> {
    return this.asRole(caller, "ADMIN", async (tx, user) => {
      const data = body(input, ["name"]);
      if (typeof data.name !== "string" || !data.name.trim() || [...data.name.trim()].length > 120) {
        throw new InvalidInputError("Instructor name must contain 1-120 characters.");
      }
      const name = data.name.trim();
      return this.idempotent(tx, user.userId, "POST /admin/instructors", key, { name }, () => tx.insertInstructor(name));
    });
  }

  publishSlot(caller: Caller | undefined, input: unknown, key: unknown): Promise<Slot> {
    return this.asRole(caller, "ADMIN", async (tx, user) => {
      const data = body(input, ["instructorId", "startsAt", "endsAt"]);
      const normalized = { instructorId: uuid(data.instructorId), startsAt: timestamp(data.startsAt), endsAt: timestamp(data.endsAt) };
      return this.idempotent(tx, user.userId, "POST /admin/lesson-slots", key, normalized, async () => {
        if (normalized.startsAt <= new Date().toISOString() || normalized.endsAt <= normalized.startsAt) {
          throw new InvalidInputError("The lesson must start in the future and end after it starts.");
        }
        if (!await tx.getInstructor(normalized.instructorId)) throw new NotFoundError();
        return tx.insertSlot(normalized);
      });
    });
  }

  book(caller: Caller | undefined, input: unknown, key: unknown): Promise<Booking> {
    return this.asRole(caller, "LEARNER", async (tx, user) => {
      const data = body(input, ["slotId"]);
      const slotId = uuid(data.slotId);

      return this.idempotent(tx, user.userId, "POST /bookings", key, { slotId }, async () => {
        const slot = await tx.lockSlot(slotId);
        if (!slot) throw new NotFoundError();
        if (slot.startsAt <= new Date().toISOString()) throw new ConflictError("SLOT_STARTED", "This lesson slot has already started.");
        if (slot.status !== "AVAILABLE" || await tx.hasActiveBooking(slotId)) {
          throw new ConflictError("SLOT_BOOKED", "This lesson slot is already booked.");
        }
        
        const booking = await tx.insertBooking(user.userId, slotId);
        await tx.setSlotStatus(slotId, "BOOKED");
        await tx.recordEvent(booking, user.userId, "BOOKING_CONFIRMED");
        return booking;
      });
    });
  }

  listOwn(caller: Caller | undefined, filters: { includeInstructorName?: unknown } = {}): Promise<Booking[]> {
    return this.asRole(caller, "LEARNER", (tx, user) => tx.listBookings(
      user.userId, optionalBoolean(filters.includeInstructorName, "includeInstructorName"),
    ));
  }

  cancel(caller: Caller | undefined, bookingId: unknown): Promise<void> {
    return this.asRole(caller, "LEARNER", async (tx, user) => {
      const id = uuid(bookingId);
      const existing = await tx.findBooking(id, false);
      if (!existing) throw new NotFoundError();
      if (existing.learnerId !== user.userId) throw new ForbiddenError();
      // Match booking's lock order: slot before booking. Re-read after waiting.
      await tx.lockSlot(existing.slotId);
      const booking = await tx.findBooking(id, true);
      if (!booking) throw new NotFoundError();
      if (booking.learnerId !== user.userId) throw new ForbiddenError();
      if (booking.status === "CANCELLED") return;
      await tx.cancelBooking(id);
      await tx.setSlotStatus(booking.slotId, "AVAILABLE");
      await tx.recordEvent(booking, user.userId, "BOOKING_CANCELLED");
    });
  }
}
