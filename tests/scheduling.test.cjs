// Tests admin permissions, booking ownership, idempotency, concurrent reservations, cancellation, and rollback.

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { Pool } = require("pg");
const Ajv = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const { config } = require("../dist/config");
const { pool } = require("../dist/data/database");
const { createApp } = require("../dist/app");
const { PostgresReadinessCheck } = require("../dist/data/readiness-check");
const { LessonSlotService } = require("../dist/domain/lesson-slots");
const { PostgresLessonSlotRepository } = require("../dist/data/lesson-slot-repository");
const { AuthService } = require("../dist/domain/auth");
const { PostgresUserRepository } = require("../dist/data/user-repository");
const { ScryptPasswordHasher } = require("../dist/security/passwords");
const { JwtTokenProvider } = require("../dist/security/tokens");
const { SchedulingService } = require("../dist/domain/scheduling");
const { PostgresSchedulingStore } = require("../dist/data/scheduling-store");
const { ForbiddenError, UnauthenticatedError } = require("../dist/domain/errors");
const contract = require("../dist/openapi.json");

const tokens = new JwtTokenProvider(randomBytes(32).toString("hex"));
const admin = { userId: randomUUID(), role: "ADMIN" };
const learnerA = { userId: randomUUID(), role: "LEARNER" };
const learnerB = { userId: randomUUID(), role: "LEARNER" };
const users = [admin, learnerA, learnerB];
const instructors = new Set();
const secondary = new Pool({ ...config.database, max: 5, connectionTimeoutMillis: 5000 });
const store = new PostgresSchedulingStore(pool);
const service = new SchedulingService(store);
const servers = [];
let origin;
let otherOrigin;
const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const definitions = JSON.parse(JSON.stringify(contract.components.schemas).replaceAll("#/components/schemas/", "#/$defs/"));
const validators = new Map();
function resolve(value) {
  if (!value.$ref) return value;
  return value.$ref.slice(2).split("/").reduce((node, key) => node[key], contract);
}
function validate(path, method, status, body) {
  const pathname = path.split("?")[0];
  const pattern = pathname.startsWith("/bookings/") ? "/bookings/{bookingId}" : pathname;
  const response = resolve(contract.paths[pattern][method.toLowerCase()].responses[status]);
  assert.ok(response, `Undocumented response ${status} for ${method} ${pattern}`);
  if (status === 204) { assert.equal(body, ""); return; }
  const key = `${pattern}:${method}:${status}`;
  if (!validators.has(key)) {
    const schema = JSON.parse(JSON.stringify(response.content["application/json"].schema).replaceAll("#/components/schemas/", "#/$defs/"));
    validators.set(key, ajv.compile({ $defs: definitions, ...schema }));
  }
  const validator = validators.get(key);
  assert.ok(validator(body), JSON.stringify(validator.errors));
}
async function start(database, scheduling = new SchedulingService(new PostgresSchedulingStore(database))) {
  const auth = new AuthService(new PostgresUserRepository(database), new ScryptPasswordHasher(), tokens);
  const app = createApp(new LessonSlotService(new PostgresLessonSlotRepository(database)), auth, tokens, scheduling, { readiness: new PostgresReadinessCheck(database), log: () => {} });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
async function call(method, path, caller, expected, input, key, base = origin) {
  const headers = {};
  if (caller) headers.Authorization = `Bearer ${tokens.issue(caller).accessToken}`;
  if (input !== undefined) headers["Content-Type"] = "application/json";
  if (key !== undefined) headers["Idempotency-Key"] = key;
  const response = await fetch(base + path, { method, headers, body: input === undefined ? undefined : JSON.stringify(input) });
  const value = response.status === 204 ? await response.text() : await response.json();
  if (expected !== null) assert.equal(response.status, expected, JSON.stringify(value));
  validate(path, method, response.status, value);
  if (value?.instructorId && path === "/admin/instructors") instructors.add(value.instructorId);
  return { status: response.status, body: value };
}
async function instructor() {
  return (await call("POST", "/admin/instructors", admin, 201, { name: "Scheduling test instructor" }, randomUUID())).body;
}
function times(offset = 0) {
  const start = new Date(Date.now() + 3 * 86400000 + offset * 3600000);
  return { startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 3600000).toISOString() };
}
async function slot(instructorId, offset = 0) {
  const id = instructorId ?? (await instructor()).instructorId;
  return (await call("POST", "/admin/lesson-slots", admin, 201, { instructorId: id, ...times(offset) }, randomUUID())).body;
}
async function reserve(value, caller = learnerA, key = randomUUID(), expected = 201, base = origin) {
  return call("POST", "/bookings", caller, expected, { slotId: value.slotId }, key, base);
}
async function count(statement, values) {
  return Number((await pool.query(statement, values)).rows[0].count);
}

before(async () => {
  for (const user of users) {
    await pool.query("INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'fixture-only', $3)", [user.userId, `${user.userId}@checks.invalid`, user.role]);
  }
  origin = await start(pool);
  otherOrigin = await start(secondary);
});
after(async () => {
  try {
    for (const server of servers) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    const ids = users.map((user) => user.userId);
    await pool.query("DELETE FROM outbox_events WHERE booking_id IN (SELECT id FROM bookings WHERE learner_id = ANY($1::uuid[]))", [ids]);
    await pool.query("DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])", [ids]);
    await pool.query("DELETE FROM bookings WHERE learner_id = ANY($1::uuid[])", [ids]);
    await pool.query("DELETE FROM lesson_slots WHERE instructor_id = ANY($1::uuid[])", [[...instructors]]);
    await pool.query("DELETE FROM instructors WHERE id = ANY($1::uuid[])", [[...instructors]]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
  } finally { await secondary.end(); await pool.end(); }
});

test("requires authentication and enforces current roles in the service layer", async () => {
  await call("GET", "/bookings", undefined, 401);
  await call("POST", "/admin/instructors", learnerA, 403, { name: "Denied" }, randomUUID());
  await call("POST", "/admin/lesson-slots", learnerA, 403, { instructorId: randomUUID(), ...times() }, randomUUID());
  await call("POST", "/bookings", admin, 403, { slotId: randomUUID() }, randomUUID());
  await assert.rejects(service.createInstructor(undefined, { name: "Denied" }, randomUUID()), UnauthenticatedError);
  await assert.rejects(service.createInstructor(learnerA, { name: "Denied" }, randomUUID()), ForbiddenError);
});

test("serves the testing page and its local assets", async () => {
  const page = await fetch(origin + "/");
  assert.equal(page.status, 200); assert.match(page.headers.get("content-type"), /text\/html/);
  const html = await page.text();
  for (const id of ["login-form", "slots", "my-bookings", "instructor-form", "slot-form"]) assert.ok(html.includes(`id="${id}"`));
  for (const path of ["/app.js", "/style.css"]) assert.equal((await fetch(origin + path)).status, 200);
});

test("admin creation is idempotent and keys are scoped to each operation", async () => {
  const key = randomUUID();
  const first = await call("POST", "/admin/instructors", admin, 201, { name: "Replay instructor" }, key);
  assert.deepEqual((await call("POST", "/admin/instructors", admin, 201, { name: "Replay instructor" }, key)).body, first.body);
  const mismatch = await call("POST", "/admin/instructors", admin, 409, { name: "Changed" }, key);
  assert.equal(mismatch.body.error.code, "IDEMPOTENCY_KEY_REUSED");
  const input = { instructorId: first.body.instructorId, ...times() };
  const published = await call("POST", "/admin/lesson-slots", admin, 201, input, key);
  assert.deepEqual((await call("POST", "/admin/lesson-slots", admin, 201, input, key)).body, published.body);
});

test("rejects overlapping, past, invalid, and unknown-instructor slots", async () => {
  const value = await slot();
  await call("POST", "/admin/lesson-slots", admin, 409, { instructorId: value.instructorId, startsAt: value.startsAt, endsAt: value.endsAt }, randomUUID());
  await call("POST", "/admin/lesson-slots", admin, 404, { instructorId: randomUUID(), ...times() }, randomUUID());
  const invalid = [
    { startsAt: "2030-02-30T10:00:00Z", endsAt: "2030-03-03T11:00:00Z" },
    { startsAt: "2030-01-01T24:00:00Z", endsAt: "2030-01-02T01:00:00Z" },
    { startsAt: "2020-01-01T10:00:00Z", endsAt: "2020-01-01T11:00:00Z" },
    { startsAt: value.startsAt, endsAt: value.startsAt },
  ];
  for (const input of invalid) await call("POST", "/admin/lesson-slots", admin, 400, { instructorId: value.instructorId, ...input }, randomUUID());
});

test("requires a key, accepts only slotId, and reports missing or started slots", async () => {
  const value = await slot();
  await call("POST", "/bookings", learnerA, 400, { slotId: value.slotId });
  await call("POST", "/bookings", learnerA, 400, { slotId: value.slotId, learnerId: learnerB.userId }, randomUUID());
  await call("POST", "/bookings", learnerA, 400, { slotId: "invalid" }, randomUUID());
  await call("POST", "/bookings", learnerA, 404, { slotId: randomUUID() }, randomUUID());
  const pastId = randomUUID();
  await pool.query("INSERT INTO lesson_slots (id, instructor_id, starts_at, ends_at) VALUES ($1, $2, now() - interval '2 days', now() - interval '1 day')", [pastId, value.instructorId]);
  const result = await reserve({ slotId: pastId }, learnerA, randomUUID(), 409);
  assert.equal(result.body.error.code, "SLOT_STARTED");
});

test("commits a booking, slot state, response snapshot, and one outbox event together", async () => {
  const value = await slot();
  const key = randomUUID();
  const first = await reserve(value, learnerA, key);
  assert.equal(first.body.status, "CONFIRMED");
  assert.equal((await pool.query("SELECT status FROM lesson_slots WHERE id = $1", [value.slotId])).rows[0].status, "BOOKED");
  assert.equal(await count("SELECT count(*) FROM outbox_events WHERE booking_id = $1 AND kind = 'BOOKING_CONFIRMED' AND status = 'PENDING'", [first.body.bookingId]), 1);
  assert.deepEqual((await reserve(value, learnerA, key, 201, otherOrigin)).body, first.body);
  const failedKey = randomUUID();
  await reserve(value, learnerB, failedKey, 409);
  assert.equal(await count("SELECT count(*) FROM idempotency_keys WHERE user_id = $1 AND key = $2", [learnerB.userId, failedKey]), 0);
});

test("keys cannot be reused with different input or leak another learner's response", async () => {
  const first = await slot(); const second = await slot(); const key = randomUUID();
  await reserve(first, learnerA, key);
  const conflict = await reserve(second, learnerA, key, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_KEY_REUSED");
  await reserve(second, learnerB, key, 201);
});

test("lists only owned bookings and rejects another learner's cancellation", async () => {
  const a = (await reserve(await slot(), learnerA)).body;
  const b = (await reserve(await slot(), learnerB)).body;
  const list = (await call("GET", "/bookings", learnerA, 200)).body.items;
  assert.ok(list.some((item) => item.bookingId === a.bookingId));
  assert.ok(!list.some((item) => item.bookingId === b.bookingId));
  await call("DELETE", `/bookings/${b.bookingId}`, learnerA, 403);
  await assert.rejects(service.cancel(learnerA, b.bookingId), ForbiddenError);
  assert.equal((await pool.query("SELECT status FROM bookings WHERE id = $1", [b.bookingId])).rows[0].status, "CONFIRMED");
});

test("can enrich owned booking history with instructor names without changing default responses", async () => {
  const created = (await reserve(await slot(), learnerA)).body;
  const legacy = (await call("GET", "/bookings", learnerA, 200)).body.items.find((item) => item.bookingId === created.bookingId);
  const named = (await call("GET", "/bookings?includeInstructorName=true", learnerA, 200)).body.items.find((item) => item.bookingId === created.bookingId);
  assert.equal(legacy.instructorName, undefined);
  assert.deepEqual(named, { ...legacy, instructorName: "Scheduling test instructor" });
  await call("GET", "/bookings?includeInstructorName=maybe", learnerA, 400);
});

test("cancellation is idempotent, allows rebooking, and an old retry cannot free the new reservation", async () => {
  const value = await slot(); const key = randomUUID();
  const first = (await reserve(value, learnerA, key)).body;
  const attempts = await Promise.all(Array.from({ length: 6 }, () => call("DELETE", `/bookings/${first.bookingId}`, learnerA, 204)));
  assert.equal(attempts.length, 6);
  const next = (await reserve(value, learnerB)).body;
  await call("DELETE", `/bookings/${first.bookingId}`, learnerA, 204);
  assert.equal((await pool.query("SELECT status FROM lesson_slots WHERE id = $1", [value.slotId])).rows[0].status, "BOOKED");
  assert.deepEqual((await reserve(value, learnerA, key)).body, first);
  assert.equal(await count("SELECT count(*) FROM bookings WHERE slot_id = $1 AND status = 'CONFIRMED'", [value.slotId]), 1);
  assert.equal(await count("SELECT count(*) FROM outbox_events WHERE booking_id = $1", [first.bookingId]), 2);
  assert.notEqual(next.bookingId, first.bookingId);
});

test("20 simultaneous requests across independent API pools produce one 201 and nineteen 409s", async () => {
  const value = await slot();
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => reserve(value, index % 2 ? learnerA : learnerB, randomUUID(), null, index % 2 ? origin : otherOrigin)));
  assert.equal(results.filter((result) => result.status === 201).length, 1);
  assert.equal(results.filter((result) => result.status === 409).length, 19);
  assert.equal(await count("SELECT count(*) FROM bookings WHERE slot_id = $1 AND status = 'CONFIRMED'", [value.slotId]), 1);
  assert.equal(await count("SELECT count(*) FROM outbox_events WHERE booking_id IN (SELECT id FROM bookings WHERE slot_id = $1)", [value.slotId]), 1);
});

test("20 concurrent same-key retries share one booking and one notification event", async () => {
  const value = await slot(); const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => reserve(value, learnerA, key, 201, index % 2 ? origin : otherOrigin)));
  for (const result of results) assert.deepEqual(result.body, results[0].body);
  assert.equal(await count("SELECT count(*) FROM bookings WHERE slot_id = $1", [value.slotId]), 1);
  assert.equal(await count("SELECT count(*) FROM outbox_events WHERE booking_id = $1", [results[0].body.bookingId]), 1);
});

test("a failure after insertion rolls back booking, slot, key, and outbox before a safe retry", async () => {
  const value = await slot(); const key = randomUUID();
  const failingStore = {
    transaction: (work) => store.transaction((tx) => work(new Proxy(tx, {
      get(target, property) {
        if (property === "recordEvent") return async () => { throw new Error("Injected outbox failure"); };
        const member = Reflect.get(target, property);
        return typeof member === "function" ? member.bind(target) : member;
      },
    }))),
  };
  const failingOrigin = await start(pool, new SchedulingService(failingStore));
  await reserve(value, learnerA, key, 500, failingOrigin);
  assert.equal(await count("SELECT count(*) FROM bookings WHERE slot_id = $1", [value.slotId]), 0);
  assert.equal(await count("SELECT count(*) FROM idempotency_keys WHERE user_id = $1 AND key = $2", [learnerA.userId, key]), 0);
  assert.equal((await pool.query("SELECT status FROM lesson_slots WHERE id = $1", [value.slotId])).rows[0].status, "AVAILABLE");
  await reserve(value, learnerA, key, 201);
});

test("a changed account role invalidates the old caller even at the service boundary", async () => {
  try {
    await pool.query("UPDATE users SET role = 'ADMIN' WHERE id = $1", [learnerB.userId]);
    await assert.rejects(service.listOwn(learnerB), UnauthenticatedError);
  } finally { await pool.query("UPDATE users SET role = 'LEARNER' WHERE id = $1", [learnerB.userId]); }
});
