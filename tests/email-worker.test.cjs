// Exercises real PostgreSQL claims and HTTP delivery, including outages, ambiguous acceptance, restart recovery, and competing workers.

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const express = require("express");
const { Pool } = require("pg");
const { pool } = require("../dist/data/database");
const { config } = require("../dist/config");
const { PostgresSchedulingStore } = require("../dist/data/scheduling-store");
const { SchedulingService } = require("../dist/domain/scheduling");
const { PostgresEmailStore } = require("../dist/data/email-store");
const { EmailWorker, EmailDeliveryError } = require("../dist/domain/email-worker");
const { HttpEmailProvider } = require("../dist/integrations/email-provider");
const { createMockEmailProvider } = require("../dist/testing/mock-email-provider");
const { loadEmailConfig } = require("../dist/email-config");

const admin = { userId: randomUUID(), role: "ADMIN" };
const learner = { userId: randomUUID(), role: "LEARNER" };
const instructorId = randomUUID();
const scheduling = new SchedulingService(new PostgresSchedulingStore(pool));
const secondary = new Pool({ ...config.database, max: 3, connectionTimeoutMillis: 5000 });
const settings = { from: "RoadBook <notifications@roadbook.test>", providerScope: "test-provider",
  leaseMs: 30000, retryWindowMs: 23 * 3600000, maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 60000 };
const logs = [];
const servers = [];
const directories = [];
let slotNumber = 0;

async function listen(app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
async function provider(options = {}) {
  const mock = createMockEmailProvider({ ...options, log: () => {} });
  const origin = await listen(mock.app);
  return { ...mock, origin, http: new HttpEmailProvider({ endpoint: `${origin}/emails`, timeoutMs: 1000 }) };
}
function store(options = {}, database = pool) { return new PostgresEmailStore(database, { ...settings, ...options }); }
function worker(http, storage = store(), options = {}) {
  return new EmailWorker(storage, http, { ...settings, ...options }, (entry) => logs.push(entry));
}
async function fixture() {
  const startsAt = new Date(Date.now() + 7 * 86400000 + slotNumber++ * 7200000);
  const slot = await scheduling.publishSlot(admin, { instructorId, startsAt: startsAt.toISOString(),
    endsAt: new Date(startsAt.getTime() + 3600000).toISOString() }, randomUUID());
  const booking = await scheduling.book(learner, { slotId: slot.slotId }, randomUUID());
  const event = (await pool.query("SELECT * FROM outbox_events WHERE booking_id = $1", [booking.bookingId])).rows[0];
  return { eventId: event.id, bookingId: booking.bookingId, slotId: slot.slotId };
}
async function row(id) { return (await pool.query("SELECT * FROM outbox_events WHERE id = $1", [id])).rows[0]; }
async function due(id) { await pool.query("UPDATE outbox_events SET available_at = clock_timestamp() - interval '1 second' WHERE id = $1", [id]); }
async function expire(id) { await pool.query("UPDATE outbox_events SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1", [id]); }
async function bookingStatus(id) { return (await pool.query("SELECT status FROM bookings WHERE id = $1", [id])).rows[0].status; }

before(async () => {
  for (const user of [admin, learner]) {
    await pool.query("INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'fixture-only', $3)",
      [user.userId, `${user.userId}@email-checks.invalid`, user.role]);
  }
  await pool.query("INSERT INTO instructors (id, name) VALUES ($1, 'Email test instructor')", [instructorId]);
});
after(async () => {
  try {
    for (const server of servers) {
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    }
    const ids = [admin.userId, learner.userId];
    await pool.query("DELETE FROM outbox_events WHERE booking_id IN (SELECT id FROM bookings WHERE learner_id = $1)", [learner.userId]);
    await pool.query("DELETE FROM idempotency_keys WHERE user_id = ANY($1::uuid[])", [ids]);
    await pool.query("DELETE FROM bookings WHERE learner_id = $1", [learner.userId]);
    await pool.query("DELETE FROM lesson_slots WHERE instructor_id = $1", [instructorId]);
    await pool.query("DELETE FROM instructors WHERE id = $1", [instructorId]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [ids]);
    for (const directory of directories) await rm(directory, { recursive: true, force: true });
  } finally { await secondary.end(); await pool.end(); }
});

test("delivers confirmation then cancellation, with provider IDs and no duplicate sends", async () => {
  const mock = await provider();
  const item = await fixture();
  await scheduling.cancel(learner, item.bookingId);
  const cancelled = (await pool.query("SELECT id FROM outbox_events WHERE booking_id = $1 AND kind = 'BOOKING_CANCELLED'", [item.bookingId])).rows[0].id;
  const delivery = worker(mock.http);
  assert.equal(await delivery.processOne(cancelled), false);
  assert.equal(await delivery.processOne(item.eventId), true);
  assert.equal(await delivery.processOne(cancelled), true);
  assert.equal(await delivery.processOne(item.eventId), false);
  const confirmedRow = await row(item.eventId);
  assert.equal(confirmedRow.status, "SENT");
  assert.ok(confirmedRow.sent_at);
  assert.ok(confirmedRow.provider_message_id);
  assert.equal(confirmedRow.lease_token, null);
  assert.equal(mock.messages.size, 2);
  assert.match([...mock.messages.values()][0].message.subject, /confirmed/);
  assert.match([...mock.messages.values()][1].message.subject, /cancelled/);
});

test("temporary failure schedules backoff, then sends the persisted message despite changed account/config", async () => {
  const mock = await provider({ mode: "flaky" });
  const item = await fixture();
  const delivery = worker(mock.http);
  const beforeAttempt = Date.now();
  await delivery.processOne(item.eventId);
  const first = await row(item.eventId);
  assert.equal(first.status, "PENDING");
  assert.equal(first.attempts, 1);
  assert.equal(first.last_error, "PROVIDER_HTTP_503");
  assert.ok(first.available_at.getTime() >= beforeAttempt + settings.retryBaseMs);
  assert.equal(await delivery.processOne(item.eventId), false);
  const oldEmail = `${learner.userId}@email-checks.invalid`;
  try {
    await pool.query("UPDATE users SET email = $2 WHERE id = $1", [learner.userId, `${learner.userId}@changed.invalid`]);
    await due(item.eventId);
    await worker(mock.http, store({ from: "Changed <changed@roadbook.test>" })).processOne(item.eventId);
    const sent = await row(item.eventId);
    assert.equal(sent.status, "SENT");
    assert.equal(sent.attempts, 2);
    assert.equal(sent.last_error, null);
    assert.deepEqual([...mock.messages.values()][0].message, first.delivery_body);
    assert.deepEqual(sent.delivery_body.to, [oldEmail]);
  } finally { await pool.query("UPDATE users SET email = $2 WHERE id = $1", [learner.userId, oldEmail]); }
});

test("outage exhausts bounded retries and leaves the reservation confirmed for human follow-up", async () => {
  const mock = await provider({ mode: "unavailable" });
  const item = await fixture();
  const delivery = worker(mock.http);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await due(item.eventId);
    await delivery.processOne(item.eventId);
    assert.equal((await row(item.eventId)).status, attempt === 3 ? "FAILED" : "PENDING");
  }
  assert.equal((await row(item.eventId)).attempts, 3);
  assert.equal(await bookingStatus(item.bookingId), "CONFIRMED");
  assert.equal(await delivery.processOne(item.eventId), false);
  assert.ok(logs.some((entry) => entry.eventId === item.eventId && entry.action === "human_follow_up"));
});

test("permanent rejection is not retried and does not cancel the booking", async () => {
  const mock = await provider({ mode: "reject" });
  const item = await fixture();
  await worker(mock.http).processOne(item.eventId);
  const result = await row(item.eventId);
  assert.equal(result.status, "FAILED");
  assert.equal(result.attempts, 1);
  assert.equal(result.last_error, "PROVIDER_HTTP_422");
  assert.equal(await bookingStatus(item.bookingId), "CONFIRMED");
});

test("competing workers using independent database pools send one event once", async () => {
  const mock = await provider();
  const item = await fixture();
  const results = await Promise.all([
    worker(mock.http).processOne(item.eventId),
    worker(mock.http, store({}, secondary)).processOne(item.eventId),
  ]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal((await row(item.eventId)).attempts, 1);
  assert.equal(mock.messages.size, 1);
});

test("expired claim is recoverable and a stale worker cannot overwrite a newer claim", async () => {
  const item = await fixture();
  const first = await store().claim(item.eventId);
  assert.equal(await store({}, secondary).claim(item.eventId), null);
  await expire(item.eventId);
  const second = await store({}, secondary).claim(item.eventId);
  assert.notEqual(first.leaseToken, second.leaseToken);
  assert.equal(await store().sent(first, randomUUID()), false);
  assert.equal(await store().failed(first, "STALE", null), false);
  assert.equal(await store().sent(second, randomUUID()), true);
});

test("provider acceptance followed by DB failure is replayed after a worker restart without a second email", async () => {
  const mock = await provider();
  const item = await fixture();
  const real = store();
  const broken = {
    claim: (id) => real.claim(id), failed: (...args) => real.failed(...args),
    sent: async () => { throw new Error("Injected lost database acknowledgement"); },
  };
  await assert.rejects(worker(mock.http, broken).processOne(item.eventId), /Injected/);
  assert.equal((await row(item.eventId)).status, "PENDING");
  assert.equal(mock.messages.size, 1);
  await expire(item.eventId);
  // New worker/store objects simulate restart; no attempt state comes from memory.
  await worker(mock.http, store({}, secondary)).processOne(item.eventId);
  const result = await row(item.eventId);
  assert.equal(result.status, "SENT");
  assert.equal(result.attempts, 2);
  assert.equal(mock.messages.size, 1);
  assert.equal(result.provider_message_id, [...mock.messages.values()][0].id);
  assert.equal(mock.attempts.get(`roadbook-email/${item.eventId}`), 1);
});

test("accepted email with a timed-out HTTP response is retried using the same key", async () => {
  const mock = await provider({ mode: "accept-then-timeout", delayMs: 2000 });
  const http = new HttpEmailProvider({ endpoint: `${mock.origin}/emails`, timeoutMs: 100 });
  const item = await fixture();
  await worker(http).processOne(item.eventId);
  assert.equal((await row(item.eventId)).last_error, "PROVIDER_TIMEOUT");
  assert.equal(mock.messages.size, 1);
  await due(item.eventId);
  await worker(http).processOne(item.eventId);
  assert.equal((await row(item.eventId)).status, "SENT");
  assert.equal(mock.messages.size, 1);
});

test("expired idempotency window stops automatic sends instead of risking a duplicate", async () => {
  const mock = await provider();
  const item = await fixture();
  await pool.query("UPDATE outbox_events SET first_attempt_at = now() - interval '24 hours' WHERE id = $1", [item.eventId]);
  await worker(mock.http).processOne(item.eventId);
  assert.equal((await row(item.eventId)).status, "FAILED");
  assert.equal((await row(item.eventId)).last_error, "IDEMPOTENCY_WINDOW_EXPIRED");
  assert.equal(mock.messages.size, 0);
});

test("a crash on the final allowed attempt cannot trigger unlimited sends", async () => {
  const mock = await provider();
  const item = await fixture();
  await pool.query("UPDATE outbox_events SET attempts = $2 WHERE id = $1", [item.eventId, settings.maxAttempts]);
  await worker(mock.http).processOne(item.eventId);
  assert.equal((await row(item.eventId)).last_error, "ATTEMPTS_EXHAUSTED");
  assert.equal((await row(item.eventId)).status, "FAILED");
  assert.equal(mock.messages.size, 0);
});

test("changing mock endpoint does not replay an already-attempted notification through another service", async () => {
  const mock = await provider();
  const item = await fixture();
  await store().claim(item.eventId);
  await expire(item.eventId);
  await worker(mock.http, store({ providerScope: "mock:http://127.0.0.1:4999" })).processOne(item.eventId);
  assert.equal((await row(item.eventId)).status, "FAILED");
  assert.equal((await row(item.eventId)).last_error, "PROVIDER_CHANGED");
  assert.equal(mock.messages.size, 0);
});

test("cancellation proceeds after a failed confirmation and remains a distinct email", async () => {
  const item = await fixture();
  await worker((await provider({ mode: "reject" })).http).processOne(item.eventId);
  await scheduling.cancel(learner, item.bookingId);
  const cancelled = (await pool.query("SELECT id FROM outbox_events WHERE booking_id = $1 AND kind = 'BOOKING_CANCELLED'", [item.bookingId])).rows[0].id;
  const mock = await provider();
  await worker(mock.http).processOne(cancelled);
  assert.equal((await row(cancelled)).status, "SENT");
  assert.match([...mock.messages.values()][0].message.subject, /cancelled/);
});

test("HTTP adapter respects Retry-After, classifies conflicts, and does not expose provider error bodies", async () => {
  const app = express();
  app.post("/rate-limit", (_req, res) => res.set("Retry-After", "7").status(429).json({ message: "private provider content" }));
  app.post("/different-body", (_req, res) => res.status(409).json({ name: "invalid_idempotent_request" }));
  app.post("/bad-response", (_req, res) => res.json({ accepted: true }));
  app.post("/forbidden", (_req, res) => res.status(403).json({ message: "private provider detail" }));
  const origin = await listen(app);
  const send = (path) => new HttpEmailProvider({ endpoint: origin + path, timeoutMs: 1000 })
    .send({ from: "a@b.test", to: ["c@d.test"], subject: "test", text: "test" }, randomUUID());
  await assert.rejects(send("/rate-limit"), (error) => error instanceof EmailDeliveryError && error.retryable && error.retryAfterMs === 7000 && !error.message.includes("private"));
  await assert.rejects(send("/different-body"), (error) => error.retryable === false);
  await assert.rejects(send("/bad-response"), (error) => error.code === "INVALID_PROVIDER_RESPONSE" && error.retryable);
  await assert.rejects(send("/forbidden"), (error) => error.retryable === false && !error.message.includes("private"));
});

test("Retry-After extending beyond the safe window requires human follow-up", async () => {
  const item = await fixture();
  const http = { send: async () => { throw new EmailDeliveryError("PROVIDER_HTTP_429", true, 24 * 3600000); } };
  await worker(http).processOne(item.eventId);
  assert.equal((await row(item.eventId)).status, "FAILED");
  assert.equal((await row(item.eventId)).attempts, 1);
});

test("mock provider preserves accepted keys across its own restart and rejects changed payloads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "roadbook-email-test-"));
  directories.push(directory);
  const statePath = join(directory, "messages.json");
  const first = await provider({ statePath });
  const message = { from: "a@b.test", to: ["c@d.test"], subject: "one", text: "hello" };
  const key = randomUUID();
  const id = await first.http.send(message, key);
  const restarted = await provider({ statePath });
  assert.equal(await restarted.http.send(message, key), id);
  assert.equal(restarted.messages.size, 1);
  await assert.rejects(restarted.http.send({ ...message, text: "changed" }, key), (error) => !error.retryable);
});

test("worker logs carry the durable event correlation ID and omit email bodies and recipient addresses", () => {
  assert.ok(logs.some((entry) => entry.event === "email_sent" && entry.correlationId === entry.eventId));
  const encoded = JSON.stringify(logs);
  assert.ok(!encoded.includes("@email-checks.invalid"));
  assert.ok(!encoded.includes("Your driving lesson"));
});

test("worker configuration uses the local mock without credentials and rejects remote mocks and short leases", () => {
  const names = ["EMAIL_MOCK_URL", "EMAIL_FROM", "EMAIL_LEASE_MS", "EMAIL_TIMEOUT_MS"];
  const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    const options = loadEmailConfig();
    assert.equal(options.endpoint, "http://127.0.0.1:4001/emails");
    assert.equal(options.providerScope, "mock:http://127.0.0.1:4001");
    assert.equal("apiKey" in options, false);
    process.env.EMAIL_MOCK_URL = "http://mock-email:4001";
    assert.equal(loadEmailConfig().endpoint, "http://mock-email:4001/emails");
    process.env.EMAIL_MOCK_URL = "http://example.com";
    assert.throws(loadEmailConfig, /local HTTP origin/);
    delete process.env.EMAIL_MOCK_URL;
    process.env.EMAIL_LEASE_MS = "1000";
    assert.throws(loadEmailConfig, /must exceed/);
  } finally {
    for (const name of names) if (original[name] === undefined) delete process.env[name]; else process.env[name] = original[name];
  }
});
