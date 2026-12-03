// Verifies readiness, safe concurrent request logs, and correlation across booking, outbox delivery, and the mock HTTP service.

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const { Pool } = require("pg");
const Ajv = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const { config } = require("../dist/config");
const { pool } = require("../dist/data/database");
const { createApp } = require("../dist/app");
const { PostgresReadinessCheck } = require("../dist/data/readiness-check");
const { PostgresLessonSlotRepository } = require("../dist/data/lesson-slot-repository");
const { LessonSlotService } = require("../dist/domain/lesson-slots");
const { AuthService } = require("../dist/domain/auth");
const { PostgresUserRepository } = require("../dist/data/user-repository");
const { ScryptPasswordHasher } = require("../dist/security/passwords");
const { JwtTokenProvider } = require("../dist/security/tokens");
const { SchedulingService } = require("../dist/domain/scheduling");
const { PostgresSchedulingStore } = require("../dist/data/scheduling-store");
const { PostgresEmailStore } = require("../dist/data/email-store");
const { EmailWorker } = require("../dist/domain/email-worker");
const { HttpEmailProvider } = require("../dist/integrations/email-provider");
const { createMockEmailProvider } = require("../dist/testing/mock-email-provider");
const { createLogger, currentCorrelationId } = require("../dist/observability/logging");
const contract = require("../dist/openapi.json");

const tokens = new JwtTokenProvider(config.jwtSecret);
const scheduling = new SchedulingService(new PostgresSchedulingStore(pool));
const healthy = new PostgresReadinessCheck(pool);
const admin = { userId: randomUUID(), role: "ADMIN" };
const learner = { userId: randomUUID(), role: "LEARNER" };
const instructorId = randomUUID();
const missingSchema = `operations_${randomUUID().replaceAll("-", "")}`;
const unavailable = new Pool({ ...config.database, host: "127.0.0.1", port: 1, connectionTimeoutMillis: 200 });
const unmigrated = new Pool({ ...config.database, options: `-c search_path=${missingSchema}`, connectionTimeoutMillis: 1000 });
const servers = [];
let origin;
const logs = [];
const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const definitions = JSON.parse(JSON.stringify(contract.components.schemas).replaceAll("#/components/schemas/", "#/$defs/"));
function resolved(value) {
  return value.$ref ? value.$ref.slice(2).split("/").reduce((target, key) => target[key], contract) : value;
}
function checkResponse(path, status, body) {
  const response = resolved(contract.paths[path].get.responses[status]);
  const schema = JSON.parse(JSON.stringify(response.content["application/json"].schema).replaceAll("#/components/schemas/", "#/$defs/"));
  const validate = ajv.compile({ $defs: definitions, ...schema });
  assert.ok(validate(body), JSON.stringify(validate.errors));
}
async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
async function start(readiness = healthy, output = logs) {
  const auth = new AuthService(new PostgresUserRepository(pool), new ScryptPasswordHasher(), tokens);
  const app = createApp(new LessonSlotService(new PostgresLessonSlotRepository(pool)), auth, tokens, scheduling,
    { readiness, log: (entry) => output.push(entry) });
  return listen(app);
}
async function get(path, base = origin, headers = {}) {
  const response = await fetch(base + path, { headers });
  const body = await response.json();
  return { response, body };
}

before(async () => {
  await pool.query(`CREATE SCHEMA ${missingSchema}`);
  for (const user of [admin, learner]) {
    await pool.query("INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'fixture-only', $3)", [user.userId, `${user.userId}@operations.invalid`, user.role]);
  }
  await pool.query("INSERT INTO instructors (id, name) VALUES ($1, 'Operations test instructor')", [instructorId]);
  origin = await start();
});
after(async () => {
  try {
    for (const server of servers) {
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    }
    const userIds = [admin.userId, learner.userId];
    await pool.query("DELETE FROM outbox_events WHERE booking_id IN (SELECT id FROM bookings WHERE learner_id = $1)", [learner.userId]);
    await pool.query("DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])", [userIds]);
    await pool.query("DELETE FROM bookings WHERE learner_id = $1", [learner.userId]);
    await pool.query("DELETE FROM lesson_slots WHERE instructor_id = $1", [instructorId]);
    await pool.query("DELETE FROM instructors WHERE id = $1", [instructorId]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
    await pool.query(`DROP SCHEMA IF EXISTS ${missingSchema}`);
  } finally { await unavailable.end(); await unmigrated.end(); await pool.end(); }
});

test("readiness validates the real database and conforms to the published contract", async () => {
  for (const path of ["/health/live", "/health/ready"]) {
    const { response, body } = await get(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("x-request-id"), /^[0-9a-f-]{36}$/);
    checkResponse(path, 200, body);
  }
});

test("database failure returns safe readiness 503 while independent liveness remains 200", async () => {
  const base = await start(new PostgresReadinessCheck(unavailable));
  const { response, body } = await get("/health/ready", base, { "X-Request-ID": "database-outage-check" });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-request-id"), "database-outage-check");
  checkResponse("/health/ready", 503, body);
  assert.equal((await get("/health/live", base)).response.status, 200);
  assert.ok(!JSON.stringify(body).includes("ECONNREFUSED"));
});

test("a reachable but unmigrated database schema does not report ready", async () => {
  const base = await start(new PostgresReadinessCheck(unmigrated));
  assert.equal((await get("/health/ready", base)).response.status, 503);
  assert.equal((await get("/health/live", base)).response.status, 200);
});

test("valid request IDs survive errors, and invalid or oversized IDs are replaced", async () => {
  const expected = `client-${randomUUID()}`;
  const accepted = await get("/bookings", origin, { "X-Request-ID": expected });
  assert.equal(accepted.response.status, 401);
  assert.equal(accepted.response.headers.get("x-request-id"), expected);
  for (const invalid of ["unsafe request/id", "x".repeat(129)]) {
    const result = await get("/health/live", origin, { "X-Request-ID": invalid });
    assert.match(result.response.headers.get("x-request-id"), /^[0-9a-f-]{36}$/);
    assert.notEqual(result.response.headers.get("x-request-id"), invalid);
  }
});

test("concurrent asynchronous requests keep their own correlation IDs and exactly one completion log", async () => {
  const output = [];
  const propagated = [];
  const base = await start({ check: async () => {
    const before = currentCorrelationId();
    await sleep(Math.floor(Math.random() * 10));
    await healthy.check();
    propagated.push([before, currentCorrelationId()]);
  } }, output);
  const ids = Array.from({ length: 20 }, () => randomUUID());
  await Promise.all(ids.map(async (id) => {
    const result = await get("/health/ready", base, { "X-Request-ID": id });
    assert.equal(result.response.status, 200);
    assert.equal(result.response.headers.get("x-request-id"), id);
  }));
  assert.equal(propagated.length, 20);
  assert.ok(propagated.every(([before, after]) => before === after && ids.includes(before)));
  for (const id of ids) {
    const completed = output.filter((entry) => entry.correlationId === id && entry.event === "request_completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0].route, "/health/ready");
    assert.equal(completed[0].status, 200);
    assert.ok(completed[0].durationMs >= 0);
    assert.equal(output.filter((entry) => entry.correlationId === id && entry.event === "request_started").length, 1);
  }
});

test("malformed bodies, authorization headers, URLs, and internal errors do not leak into logs", async () => {
  const output = [];
  const secret = `private-value-${randomUUID()}`;
  const base = await start({ check: async () => { throw new Error(secret); } }, output);
  const response = await fetch(`${base}/auth/login?password=${secret}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}`, "X-Request-ID": "safe-parser-check" },
    body: `{"password":"${secret}", invalid JSON`,
  });
  assert.equal(response.status, 400);
  await response.json();
  await get(`/unknown-${secret}?token=${secret}`, base);
  await get("/health/ready", base);
  const encoded = JSON.stringify(output);
  assert.ok(!encoded.includes(secret));
  assert.ok(!encoded.includes("stack"));
  assert.ok(output.some((entry) => entry.event === "request_completed" && entry.status === 400 && entry.correlationId === "safe-parser-check"));
  assert.ok(output.some((entry) => entry.event === "readiness_failed"));
});

test("aborted requests are logged once with the original request ID", async () => {
  const output = [];
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const base = await start({ check: async () => { entered(); await pending; } }, output);
  const controller = new AbortController();
  const id = randomUUID();
  const request = fetch(`${base}/health/ready`, { signal: controller.signal, headers: { "X-Request-ID": id } });
  await started;
  controller.abort();
  await assert.rejects(request);
  try {
    // Wait for the server to observe the disconnected socket before permitting its response.
    for (let i = 0; i < 200 && !output.some((entry) => entry.event === "request_aborted"); i++) await sleep(5);
    assert.equal(output.filter((entry) => entry.correlationId === id && entry.event === "request_aborted").length, 1);
    assert.equal(output.filter((entry) => entry.correlationId === id && entry.event === "request_completed").length, 0);
  } finally { release(); }
});

test("correlation follows an HTTP booking through PostgreSQL, the worker, and the separate mock service", async () => {
  const start = new Date(Date.now() + 8 * 86400000);
  const slot = await scheduling.publishSlot(admin, { instructorId, startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 3600000).toISOString() }, randomUUID());
  const id = `booking-${randomUUID()}`;
  const response = await fetch(`${origin}/bookings`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.issue(learner).accessToken}`,
      "X-Request-ID": id, "Idempotency-Key": randomUUID() }, body: JSON.stringify({ slotId: slot.slotId }),
  });
  assert.equal(response.status, 201);
  const booking = await response.json();
  const event = (await pool.query("SELECT * FROM outbox_events WHERE booking_id = $1", [booking.bookingId])).rows[0];
  assert.equal(event.payload.correlationId, id);
  const mockLogs = [];
  const mock = createMockEmailProvider({ log: (entry) => mockLogs.push(entry) });
  const mockOrigin = await listen(mock.app);
  const options = { from: "RoadBook <notifications@roadbook.test>", providerScope: `mock:${mockOrigin}`, leaseMs: 30000, retryWindowMs: 23 * 3600000,
    maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 5000 };
  const workerLogs = [];
  const delivery = new EmailWorker(new PostgresEmailStore(pool, options), new HttpEmailProvider({ endpoint: `${mockOrigin}/emails`, timeoutMs: 1000 }), options,
    (entry) => workerLogs.push(entry));
  await delivery.processOne(event.id);
  assert.equal(mock.messages.size, 1);
  assert.ok(workerLogs.some((entry) => entry.event === "email_sent" && entry.correlationId === id && entry.eventId === event.id));
  assert.ok(mockLogs.some((entry) => entry.event === "request_completed" && entry.route === "/emails" && entry.correlationId === id));
  assert.equal((await pool.query("SELECT status FROM outbox_events WHERE id = $1", [event.id])).rows[0].status, "SENT");
});

test("the default log writer emits valid JSON with fixed service, timestamp, event, and severity", () => {
  const lines = [];
  const original = console.log;
  try {
    console.log = (line) => lines.push(line);
    createLogger("operations-test")("info", "verified", { detail: "safe" });
  } finally { console.log = original; }
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.event, "verified");
  assert.equal(entry.level, "info");
  assert.equal(entry.service, "operations-test");
  assert.ok(Number.isFinite(Date.parse(entry.timestamp)));
});
