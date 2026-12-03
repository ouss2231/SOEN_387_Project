// Applies numbered database migrations or runs constraint checks through PostgreSQL inside Docker.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = new URL("../", import.meta.url);
const command = process.argv[2];
let sql;

if (command === "migrate") {
  const directory = new URL("db/migrations/", root);
  const names = (await readdir(directory))
    .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  if (names.length === 0) throw new Error("No migration files found.");

  // Serialize migration runners; schema changes and their history commit together.
  sql = `BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(387, 1);
CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

  for (const name of names) {
    const source = await readFile(new URL(name, directory), "utf8");
    // Exclude only the purpose header; preserve existing checksums and detect migration-body changes.
    const migrationBody = source.replace(/^-- File purpose: [^\r\n]*\r?\n\r?\n/, "");
    const checksum = createHash("sha256").update(migrationBody).digest("hex");
    // The filename whitelist and hex checksum make these SQL literals safe.
    sql += `
DO $migration$
BEGIN
    IF EXISTS (SELECT FROM schema_migrations
               WHERE name = '${name}' AND checksum <> '${checksum}') THEN
        RAISE EXCEPTION 'Applied migration changed: ${name}. Create a new migration instead.';
    END IF;
END $migration$;
SELECT NOT EXISTS (SELECT FROM schema_migrations WHERE name = '${name}') AS should_apply
\\gset
\\if :should_apply
${source}
INSERT INTO schema_migrations (name, checksum) VALUES ('${name}', '${checksum}');
\\echo Applied ${name}
\\else
\\echo Already applied ${name}
\\endif
`;
  }
  sql += "COMMIT;\n";
} else if (command === "check") {
  sql = await readFile(new URL("db/checks/constraints.sql", root), "utf8");
} else {
  throw new Error("Usage: node scripts/db.mjs migrate|check");
}

// Use the container's psql, so no host PostgreSQL or new npm dependency is needed.
// The fixed shell command reads the container environment without printing secrets.
const result = spawnSync(
  "docker",
  [
    "compose", "exec", "-T", "db", "sh", "-c",
    'exec psql -X --set=ON_ERROR_STOP=1 --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"',
  ],
  { cwd: fileURLToPath(root), input: sql, encoding: "utf8", stdio: ["pipe", "inherit", "inherit"] },
);

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
