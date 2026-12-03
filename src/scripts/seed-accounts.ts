// Prepares two learner accounts and one admin with hashed passwords, preserving matching existing accounts.

import { pool } from "../data/database";
import { ScryptPasswordHasher } from "../security/passwords";

async function seedAccounts() {
  const passwords = new ScryptPasswordHasher();
  const accounts = [
    { prefix: "INITIAL_LEARNER", role: "LEARNER" },
    { prefix: "INITIAL_LEARNER_B", role: "LEARNER" },
    { prefix: "INITIAL_ADMIN", role: "ADMIN" },
  ];
  const emails = accounts.map(({ prefix }) => process.env[`${prefix}_EMAIL`]?.trim().toLowerCase());
  if (new Set(emails).size !== accounts.length) {
    throw new Error("The three initial accounts must have distinct email addresses.");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(387, 2)");
    for (const { prefix, role } of accounts) {
      const email = process.env[`${prefix}_EMAIL`]?.trim().toLowerCase();
      const password = process.env[`${prefix}_PASSWORD`];
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320 ||
          !password || password.length < 16 || [...password].length > 256) {
        throw new Error(`Invalid ${prefix} configuration. Run npm run db:env; passwords need at least 16 characters.`);
      }
      const encoded = await passwords.hash(password);
      await client.query(`
        INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3)
        ON CONFLICT (email) DO NOTHING
      `, [email, encoded, role]);
      const { rows } = await client.query("SELECT password_hash, role FROM users WHERE email = $1", [email]);
      if (rows[0]?.role !== role || !await passwords.verify(password, rows[0].password_hash)) {
        throw new Error("An existing account differs from .env. No account credentials or roles were overwritten.");
      }
    }
    await client.query("COMMIT");
    console.log("Initial accounts ready: two learners and one admin. Credentials remain private in .env.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

seedAccounts().catch((error) => {
  console.error("Account setup failed:", error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
