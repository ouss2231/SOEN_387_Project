// Tests availability, filters, instructor names, response contracts, and safe database-failure handling.

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { Pool } = require("pg");
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const { createApp } = require("../dist/app");
const { PostgresReadinessCheck } = require("../dist/data/readiness-check");
const { config } = require("../dist/config");
const { pool } = require("../dist/data/database");
const { PostgresLessonSlotRepository } = require("../dist/data/lesson-slot-repository");
const { LessonSlotService } = require("../dist/domain/lesson-slots");
const { AuthService } = require("../dist/domain/auth");
const { PostgresUserRepository } = require("../dist/data/user-repository");
const { ScryptPasswordHasher } = require("../dist/security/passwords");
const { JwtTokenProvider } = require("../dist/security/tokens");
const { SchedulingService } = require("../dist/domain/scheduling");
const { PostgresSchedulingStore } = require("../dist/data/scheduling-store");
const contract = require("../dist/openapi.json");

const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validators = new Map();
function resolve(value) {
  if (!value.$ref) return value;
  return value.$ref.slice(2).split("/").reduce((target, key) => target[key], contract);
}
function checkResponse(status, body) {
  if (!validators.has(status)) {
    const response = resolve(contract.paths["/lesson-slots"].get.responses[status]);
    validators.set(status, ajv.compile(resolve(response.content["application/json"].schema)));
  }
  const validate = validators.get(status);
  assert.ok(validate(body), JSON.stringify(validate.errors));
}

const instructorA = randomUUID();
const instructorB = randomUUID();
const learner = randomUUID();
const ids = Array.from({ length: 6 }, () => randomUUID());
const day = new Date(Date.now() + 3 * 86400000);
day.setUTCHours(0, 30, 0, 0);
const date = day.toISOString().slice(0, 10);
const at = (hours) => new Date(day.getTime() + hours * 3600000);
let server;
let base;

async function startServer(database) {
  const service = new LessonSlotService(new PostgresLessonSlotRepository(database));
  const tokens = new JwtTokenProvider(config.jwtSecret);
  const auth = new AuthService(new PostgresUserRepository(database), new ScryptPasswordHasher(), tokens);
  const instance = createApp(service, auth, tokens, new SchedulingService(new PostgresSchedulingStore(database)), { readiness: new PostgresReadinessCheck(database), log: () => {} }).listen(0, "127.0.0.1");
  await once(instance, "listening");
  return instance;
}
async function closeServer(instance) {
  if (instance) await new Promise((resolve, reject) => instance.close((error) => error ? reject(error) : resolve()));
}
async function get(path, expectedStatus, origin = base) {
  const response = await fetch(origin + path);
  assert.equal(response.status, expectedStatus);
  assert.match(response.headers.get("content-type"), /application\/json/);
  const body = await response.json();
  if (path.startsWith("/lesson-slots")) checkResponse(expectedStatus, body);
  return body;
}

before(async () => {
  const client = await pool.connect();
  try {
    // Verify UTC date filtering even with a different database session timezone.
    await client.query("SET TIME ZONE 'Pacific/Honolulu'");
    await client.query("BEGIN");
    await client.query("INSERT INTO instructors (id, name) VALUES ($1, 'HTTP check A'), ($2, 'HTTP check B')", [instructorA, instructorB]);
    await client.query("INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'test-fixture-only', 'LEARNER')", [learner, `${learner}@checks.invalid`]);
    const fixtures = [
      [ids[0], instructorA, 0, "AVAILABLE"],
      [ids[1], instructorA, 1, "BOOKED"],
      [ids[2], instructorA, 2, "AVAILABLE"],
      [ids[3], instructorA, 24, "AVAILABLE"],
      [ids[4], instructorA, -144, "AVAILABLE"],
      [ids[5], instructorB, 0, "AVAILABLE"],
    ];
    for (const [id, instructor, offset, status] of fixtures) {
      await client.query("INSERT INTO lesson_slots (id, instructor_id, starts_at, ends_at, status) VALUES ($1, $2, $3, $4, $5)", [id, instructor, at(offset), at(offset + 0.5), status]);
    }
    // Deliberately inconsistent slot state: a confirmed booking must still hide it.
    await client.query("INSERT INTO bookings (learner_id, slot_id) VALUES ($1, $2)", [learner, ids[2]]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  server = await startServer(pool);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  try {
    await closeServer(server);
    await pool.query("DELETE FROM bookings WHERE learner_id = $1", [learner]);
    await pool.query("DELETE FROM lesson_slots WHERE instructor_id = ANY($1::uuid[])", [[instructorA, instructorB]]);
    await pool.query("DELETE FROM instructors WHERE id = ANY($1::uuid[])", [[instructorA, instructorB]]);
    await pool.query("DELETE FROM users WHERE id = $1", [learner]);
  } finally {
    await pool.end();
  }
});

test("lists future unreserved slots and excludes past, booked, and actively reserved slots", async () => {
  const { items } = await get("/lesson-slots", 200);
  const actual = new Set(items.map((item) => item.slotId));
  for (const id of [ids[0], ids[3], ids[5]]) assert.ok(actual.has(id));
  for (const id of [ids[1], ids[2], ids[4]]) assert.ok(!actual.has(id));
  const order = items.map((item) => `${item.startsAt}/${item.slotId}`);
  assert.deepEqual(order, [...order].sort());
});

test("filters by a UTC date and instructor, returning the documented slot shape", async () => {
  const { items } = await get(`/lesson-slots?date=${date}&instructorId=${instructorA}`, 200);
  assert.deepEqual(items, [{ slotId: ids[0], instructorId: instructorA, startsAt: at(0).toISOString(), endsAt: at(0.5).toISOString(), status: "AVAILABLE" }]);
});

test("supports the instructor filter alone", async () => {
  const { items } = await get(`/lesson-slots?instructorId=${instructorB}`, 200);
  assert.deepEqual(items.map((item) => item.slotId), [ids[5]]);
});

test("includes instructor names on request while preserving the legacy response by default", async () => {
  const path = `/lesson-slots?date=${date}&instructorId=${instructorA}`;
  const legacy = await get(path, 200);
  const enriched = await get(`${path}&includeInstructorName=true`, 200);
  assert.deepEqual(enriched.items, legacy.items.map((item) => ({ ...item, instructorName: "HTTP check A" })));
  assert.deepEqual(await get(`${path}&includeInstructorName=false`, 200), legacy);
  const other = await get(`/lesson-slots?instructorId=${instructorB}&includeInstructorName=true`, 200);
  assert.equal(other.items[0].instructorName, "HTTP check B");
});

test("returns an empty list for an unknown valid instructor UUID", async () => {
  assert.deepEqual(await get(`/lesson-slots?instructorId=${randomUUID()}`, 200), { items: [] });
});

test("rejects malformed, impossible, repeated, and SQL-shaped filter values", async () => {
  const queries = [
    "date=2026-02-30", "date=not-a-date", "date=0000-01-01", "date=",
    "instructorId=not-a-uuid", `date=${date}&date=${date}`,
    `instructorId=${instructorA}&instructorId=${instructorB}`,
    `instructorId=${encodeURIComponent("' OR TRUE --")}`,
    "includeInstructorName=maybe", "includeInstructorName=true&includeInstructorName=false",
  ];
  for (const query of queries) {
    const body = await get(`/lesson-slots?${query}`, 400);
    assert.equal(body.error.code, "INVALID_INPUT");
  }
});

test("keeps liveness, published contract, and unknown-route behavior working", async () => {
  assert.deepEqual(await get("/health/live", 200), { service: "roadbook", status: "ok" });
  assert.deepEqual(await get("/openapi.json", 200), contract);
  assert.equal((await get("/unknown", 404)).error.code, "NOT_FOUND");
});

test("returns safe 503 JSON on a real database connection failure while liveness remains up", async () => {
  const unavailable = new Pool({ ...config.database, port: 1, connectionTimeoutMillis: 300 });
  const instance = await startServer(unavailable);
  try {
    const origin = `http://127.0.0.1:${instance.address().port}`;
    const body = await get("/lesson-slots", 503, origin);
    assert.deepEqual(body, { error: { code: "SERVICE_UNAVAILABLE", message: "Lesson availability is temporarily unavailable." } });
    assert.deepEqual(await get("/health/live", 200, origin), { service: "roadbook", status: "ok" });
  } finally {
    await closeServer(instance);
    await unavailable.end();
  }
});
