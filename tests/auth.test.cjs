// Tests password hashing, login, token verification, current-account checks, and safe authentication errors.

const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const Ajv2020 = require("ajv/dist/2020");
const addFormats = require("ajv-formats");
const { createApp } = require("../dist/app");
const { PostgresReadinessCheck } = require("../dist/data/readiness-check");
const { config } = require("../dist/config");
const { pool } = require("../dist/data/database");
const { PostgresLessonSlotRepository } = require("../dist/data/lesson-slot-repository");
const { PostgresUserRepository } = require("../dist/data/user-repository");
const { LessonSlotService } = require("../dist/domain/lesson-slots");
const { AuthService } = require("../dist/domain/auth");
const { ScryptPasswordHasher } = require("../dist/security/passwords");
const { JwtTokenProvider } = require("../dist/security/tokens");
const { SchedulingService } = require("../dist/domain/scheduling");
const { PostgresSchedulingStore } = require("../dist/data/scheduling-store");
const contract = require("../dist/openapi.json");

const passwords = new ScryptPasswordHasher();
const secret = randomBytes(32).toString("hex");
const tokens = new JwtTokenProvider(secret);
const learner = { id: randomUUID(), password: randomBytes(24).toString("hex"), role: "LEARNER" };
const admin = { id: randomUUID(), password: randomBytes(24).toString("hex"), role: "ADMIN" };
learner.email = `${learner.id}@checks.invalid`;
admin.email = `${admin.id}@checks.invalid`;
let server;
let origin;
const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validators = new Map();
function resolve(value) {
  if (!value.$ref) return value;
  return value.$ref.slice(2).split("/").reduce((target, key) => target[key], contract);
}
function validateResponse(path, method, status, body) {
  const key = `${path}/${method}/${status}`;
  if (!validators.has(key)) {
    const response = resolve(contract.paths[path][method].responses[status]);
    validators.set(key, ajv.compile(resolve(response.content["application/json"].schema)));
  }
  const validate = validators.get(key);
  assert.ok(validate(body), JSON.stringify(validate.errors));
}
async function start(database) {
  const auth = new AuthService(new PostgresUserRepository(database), passwords, tokens);
  const app = createApp(new LessonSlotService(new PostgresLessonSlotRepository(database)), auth, tokens, new SchedulingService(new PostgresSchedulingStore(database)), { readiness: new PostgresReadinessCheck(database), log: () => {} });
  const instance = app.listen(0, "127.0.0.1");
  await once(instance, "listening");
  return instance;
}
async function close(instance) {
  if (instance) await new Promise((resolve, reject) => instance.close((error) => error ? reject(error) : resolve()));
}
async function request(path, expected, options = {}, base = origin) {
  const response = await fetch(base + path, options);
  assert.equal(response.status, expected);
  assert.equal(response.headers.get("cache-control"), "no-store");
  if (expected === 401) assert.equal(response.headers.get("www-authenticate"), "Bearer");
  const body = await response.json();
  validateResponse(path, (options.method ?? "GET").toLowerCase(), expected, body);
  return body;
}
function login(account, extra = {}) {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: account.email, password: account.password, ...extra }) };
}
const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });

before(async () => {
  for (const account of [learner, admin]) {
    account.hash = await passwords.hash(account.password);
    await pool.query("INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, $3, $4)", [account.id, account.email, account.hash, account.role]);
  }
  server = await start(pool);
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  try {
    await close(server);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [[learner.id, admin.id]]);
  } finally {
    await pool.end();
  }
});

test("password hashes use unique salts and verify without storing the original password", async () => {
  const second = await passwords.hash(learner.password);
  assert.notEqual(second, learner.hash);
  assert.ok(!learner.hash.includes(learner.password));
  assert.ok(await passwords.verify(learner.password, second));
  assert.equal(await passwords.verify("incorrect", second), false);
  assert.equal(await passwords.verify(learner.password, "malformed-hash"), false);
});

test("learner and admin can log in and read only their own profile", async () => {
  for (const account of [learner, admin]) {
    const session = await request("/auth/login", 200, login(account));
    const caller = tokens.verify(session.accessToken);
    assert.deepEqual(caller, { userId: account.id, role: account.role });
    const profile = await request("/auth/me", 200, bearer(session.accessToken));
    assert.deepEqual(profile, { userId: account.id, email: account.email, role: account.role });
    assert.equal(profile.passwordHash, undefined);
  }
});

test("normalizes email casing while keeping password matching exact", async () => {
  await request("/auth/login", 200, login({ ...learner, email: learner.email.toUpperCase() }));
  await request("/auth/login", 401, login({ ...learner, password: ` ${learner.password}` }));
});

test("unknown email and wrong password return the same generic error", async () => {
  const wrong = await request("/auth/login", 401, login({ ...learner, password: "incorrect" }));
  const unknown = await request("/auth/login", 401, login({ email: `${randomUUID()}@checks.invalid`, password: "incorrect" }));
  assert.deepEqual(wrong, unknown);
  assert.deepEqual(wrong, { error: { code: "UNAUTHENTICATED", message: "Invalid email or password." } });
});

test("rejects missing fields, invalid email, oversized passwords, and supplied roles", async () => {
  for (const body of [{}, [], null, { email: learner.email }, { email: "invalid", password: "x" }, { email: learner.email, password: "x".repeat(257) }, { email: learner.email, password: learner.password, role: "ADMIN" }]) {
    await request("/auth/login", 400, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
});

test("returns safe errors for malformed JSON, oversized bodies, and wrong content type", async () => {
  await request("/auth/login", 400, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"password":' });
  await request("/auth/login", 413, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "x".repeat(9000) }) });
  await request("/auth/login", 415, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "not JSON" });
});

test("requires a Bearer token and rejects malformed or tampered tokens", async () => {
  await request("/auth/me", 401);
  await request("/auth/me", 401, { headers: { Authorization: "Basic abc" } });
  await request("/auth/me", 401, bearer("not-a-jwt"));
  const original = tokens.issue({ userId: learner.id, role: "LEARNER" }).accessToken.split(".");
  original[1] = Buffer.from(JSON.stringify({ ...jwt.decode(original.join(".")), role: "ADMIN" })).toString("base64url");
  await request("/auth/me", 401, bearer(original.join(".")));
});

test("rejects expired, foreign, unsigned, wrong-algorithm, and incomplete tokens", async () => {
  const baseOptions = { subject: learner.id, issuer: "roadbook", audience: "roadbook-api", expiresIn: 900, algorithm: "HS256" };
  const key = Buffer.from(secret, "hex");
  const candidates = [
    jwt.sign({ role: "LEARNER" }, key, { ...baseOptions, expiresIn: -1 }),
    jwt.sign({ role: "LEARNER" }, randomBytes(32), baseOptions),
    jwt.sign({ role: "LEARNER" }, key, { ...baseOptions, issuer: "another-service" }),
    jwt.sign({ role: "LEARNER" }, key, { ...baseOptions, audience: "another-api" }),
    jwt.sign({ role: "LEARNER" }, key, { ...baseOptions, algorithm: "HS512" }),
    jwt.sign({ role: "LEARNER" }, "", { ...baseOptions, algorithm: "none" }),
    jwt.sign({ role: "LEARNER", sub: learner.id }, key, { issuer: "roadbook", audience: "roadbook-api" }),
    jwt.sign({ role: "OWNER" }, key, baseOptions),
    jwt.sign({ role: "LEARNER" }, key, { ...baseOptions, subject: "not-a-uuid" }),
  ];
  for (const token of candidates) await request("/auth/me", 401, bearer(token));
});

test("rechecks account existence and role in the service layer", async () => {
  await request("/auth/me", 401, bearer(tokens.issue({ userId: randomUUID(), role: "LEARNER" }).accessToken));
  const token = tokens.issue({ userId: learner.id, role: "LEARNER" }).accessToken;
  try {
    await pool.query("UPDATE users SET role = 'ADMIN' WHERE id = $1", [learner.id]);
    await request("/auth/me", 401, bearer(token));
  } finally {
    await pool.query("UPDATE users SET role = 'LEARNER' WHERE id = $1", [learner.id]);
  }
});

test("does not trust a directly supplied caller without a matching account", async () => {
  const service = new AuthService(new PostgresUserRepository(pool), passwords, tokens);
  await assert.rejects(service.currentUser(undefined));
  await assert.rejects(service.currentUser({ userId: learner.id, role: "ADMIN" }));
});

test("returns safe 503 authentication errors when the database is unavailable", async () => {
  const unavailable = new Pool({ ...config.database, port: 1, connectionTimeoutMillis: 300 });
  const instance = await start(unavailable);
  const base = `http://127.0.0.1:${instance.address().port}`;
  try {
    const loginError = await request("/auth/login", 503, login(learner), base);
    const meError = await request("/auth/me", 503, bearer(tokens.issue({ userId: learner.id, role: "LEARNER" }).accessToken), base);
    assert.deepEqual(loginError, meError);
    assert.equal(loginError.error.message, "Authentication service is temporarily unavailable.");
  } finally {
    await close(instance);
    await unavailable.end();
  }
});
