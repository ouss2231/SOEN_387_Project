// Checks login and protected profile access using private credentials without printing passwords or tokens.

import { loadEnvFile } from "node:process";
loadEnvFile();

const name = process.argv[2] ?? "learner";
const prefix = { learner: "INITIAL_LEARNER", "learner-b": "INITIAL_LEARNER_B", admin: "INITIAL_ADMIN" }[name];
if (!prefix) throw new Error("Use npm run check:login -- learner|learner-b|admin");
const email = process.env[`${prefix}_EMAIL`];
const password = process.env[`${prefix}_PASSWORD`];
if (!email || !password) throw new Error("Run npm run db:env and npm run db:seed first.");
const origin = `http://127.0.0.1:${process.env.PORT ?? 3000}`;

const login = await fetch(`${origin}/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, password }),
});
if (login.status !== 200) throw new Error(`Login returned HTTP ${login.status}. Check the API and account setup.`);
const { accessToken, expiresIn } = await login.json();
console.log(`Login succeeded. Token lifetime: ${expiresIn} seconds. Token kept in memory.`);

const me = await fetch(`${origin}/auth/me`, { headers: { Authorization: `Bearer ${accessToken}` } });
if (me.status !== 200) throw new Error(`Authenticated profile returned HTTP ${me.status}.`);
const profile = await me.json();
console.log(`Authenticated as ${profile.email}; role: ${profile.role}.`);

const missing = await fetch(`${origin}/auth/me`);
if (missing.status !== 401) throw new Error("An unauthenticated request was not rejected.");
console.log("A request without a token was correctly rejected with HTTP 401.");
