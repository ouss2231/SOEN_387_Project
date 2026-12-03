// Checks permissions, concurrent booking, safe retries, cancellation, and restart persistence.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { config } from "../config";

import { pool } from "../data/database";
import type { Booking, Instructor, Slot } from "../domain/scheduling";

const origin = `http://127.0.0.1:${config.port}`;
const markerPath = "tmp/workflow-state.json";
interface Session { token: string; prefix: string }
interface Marker { booking: Booking; slotId: string; key: string; owner: string }

async function verifyEmails(bookingIds: string[]) {
  const deadline = Date.now() + 30000;
  do {
    const { rows } = await pool.query<{ status: string }>("SELECT status FROM outbox_events WHERE booking_id = ANY($1::uuid[])", [bookingIds]);
    if (rows.some((row) => row.status === "FAILED")) throw new Error("A notification requires human follow-up. Run email:status to inspect it.");
    if (rows.length > 0 && rows.every((row) => row.status === "SENT")) {
      console.log("PASS: the separate mock accepted all expected notifications; delivery results are saved in PostgreSQL.");
      return;
    }
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error("Notifications are still pending. Check the worker and mock provider, then inspect email:status.");
}

async function api(method: string, path: string, session?: Session, body?: unknown, key?: string) {
  const headers: Record<string, string> = {};
  if (session) headers.Authorization = `Bearer ${session.token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (key) headers["Idempotency-Key"] = key;
  const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
}
async function login(prefix: string): Promise<Session> {
  const email = process.env[`${prefix}_EMAIL`]; const password = process.env[`${prefix}_PASSWORD`];
  if (!email || !password) throw new Error("Run db:env and db:seed first.");
  const result = await api("POST", "/auth/login", undefined, { email, password });
  assert.equal(result.status, 200, "Login failed. Check the running API and configured accounts.");
  return { token: result.body.accessToken, prefix };
}
async function activeCount(slotId: string) {
  const { rows } = await pool.query("SELECT count(*)::int AS count FROM bookings WHERE slot_id = $1 AND status = 'CONFIRMED'", [slotId]);
  return rows[0].count as number;
}
async function verifySaved() {
  const marker = JSON.parse(await readFile(markerPath, "utf8")) as Marker;
  const owner = await login(marker.owner);
  const list = await api("GET", "/bookings", owner);
  assert.equal(list.status, 200);
  assert.ok(list.body.items.some((booking: Booking) => booking.bookingId === marker.booking.bookingId && booking.status === "CONFIRMED"));
  const replay = await api("POST", "/bookings", owner, { slotId: marker.slotId }, marker.key);
  assert.equal(replay.status, 201); assert.deepEqual(replay.body, marker.booking);
  assert.equal(await activeCount(marker.slotId), 1);
  if (process.argv.includes("--email")) await verifyEmails([marker.booking.bookingId]);
  console.log("PASS: saved booking and idempotent response survived restart; one active booking remains.");
}
async function checkWorkflow() {
  if (process.argv.slice(2).some((argument) => !["--verify", "--email"].includes(argument))) throw new Error("Supported options: --verify, --email.");
  assert.equal((await api("GET", "/health/ready")).status, 200, "The API is not ready. Check PostgreSQL and migrations.");
  if (process.argv.includes("--verify")) return verifySaved();
  const admin = await login("INITIAL_ADMIN");
  const learners = [await login("INITIAL_LEARNER"), await login("INITIAL_LEARNER_B")];
  const instructorResult = await api("POST", "/admin/instructors", admin, { name: "Jordan Lee" }, randomUUID());
  assert.equal(instructorResult.status, 201);
  const instructor = instructorResult.body as Instructor;
  const startsAt = new Date(Date.now() + 2 * 86400000).toISOString();
  const endsAt = new Date(Date.parse(startsAt) + 3600000).toISOString();
  const slotInput = { instructorId: instructor.instructorId, startsAt, endsAt };
  assert.equal((await api("POST", "/admin/lesson-slots", learners[0], slotInput, randomUUID())).status, 403);
  console.log("PASS: a learner cannot publish an admin slot (403).");

  const published = await api("POST", "/admin/lesson-slots", admin, slotInput, randomUUID());
  assert.equal(published.status, 201); const slot = published.body as Slot;
  const requests = Array.from({ length: 20 }, (_, index) => ({ owner: learners[index % 2], key: randomUUID() }));
  const results = await Promise.all(requests.map(async (request) => ({ ...request, result: await api("POST", "/bookings", request.owner, { slotId: slot.slotId }, request.key) })));
  assert.equal(results.filter(({ result }) => result.status === 201).length, 1);
  assert.equal(results.filter(({ result }) => result.status === 409).length, 19);
  assert.equal(await activeCount(slot.slotId), 1);
  const winner = results.find(({ result }) => result.status === 201)!;

  const other = learners.find((learner) => learner.prefix !== winner.owner.prefix)!;
  const booking = winner.result.body as Booking;
  console.log("PASS: 20 simultaneous requests -> one 201, nineteen 409s, one active booking in PostgreSQL.");
  const replay = await api("POST", "/bookings", winner.owner, { slotId: slot.slotId }, winner.key);
  assert.equal(replay.status, 201); assert.deepEqual(replay.body, booking);
  console.log("PASS: retrying the same key returns the original booking.");
  assert.equal((await api("DELETE", `/bookings/${booking.bookingId}`, other)).status, 403);
  assert.equal(await activeCount(slot.slotId), 1);

  console.log("PASS: another learner cannot cancel the booking (403); the booking is unchanged.");
  assert.equal((await api("DELETE", `/bookings/${booking.bookingId}`, winner.owner)).status, 204);
  assert.equal((await api("DELETE", `/bookings/${booking.bookingId}`, winner.owner)).status, 204);
  assert.equal(await activeCount(slot.slotId), 0);
  const key = randomUUID();

  const replacement = await api("POST", "/bookings", other, { slotId: slot.slotId }, key);
  assert.equal(replacement.status, 201); assert.equal(await activeCount(slot.slotId), 1);
  console.log("PASS: cancellation is safe to repeat, and another learner can reserve the released slot.");
  const { rows } = await pool.query("SELECT count(*)::int AS count FROM outbox_events WHERE booking_id = ANY($1::uuid[])", [[booking.bookingId, replacement.body.bookingId]]);
  assert.equal(rows[0].count, 3);

  console.log("PASS: confirmation/cancellation events are durable.");
  if (process.argv.includes("--email")) await verifyEmails([booking.bookingId, replacement.body.bookingId]);
  await mkdir("tmp", { recursive: true });

  const marker: Marker = { booking: replacement.body, slotId: slot.slotId, key, owner: other.prefix };
  await writeFile(markerPath, JSON.stringify(marker, null, 2), { mode: 0o600 });
  const command = process.argv.includes("--email") ? "check:integration" : "check:workflow";
  console.log(`Saved booking: ${marker.booking.bookingId}. Run npm run ${command} -- --verify after a restart.`);
}

checkWorkflow().catch((error) => {

  // Do not dump assertion actual/expected payloads, which could contain tokens.

  console.error("Workflow check failed:", error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
