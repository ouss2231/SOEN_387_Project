// Checks database connectivity and the required migration history before the API reports itself ready.

import type { Pool } from "pg";
import type { ReadinessCheck } from "../domain/health";

const requiredMigrations = ["001_initial.sql", "002_idempotency_outbox.sql", "003_email_delivery.sql"];

export class PostgresReadinessCheck implements ReadinessCheck {
  constructor(private readonly database: Pool) {}

  async check(): Promise<void> {
    const query = {
      text: "SELECT count(*) FROM schema_migrations WHERE name = ANY($1::text[])",
      values: [requiredMigrations], query_timeout: 1500,
    };
    const { rows } = await this.database.query<{ count: string }>(query);
    if (Number(rows[0]?.count) !== requiredMigrations.length) throw new Error("Required migrations have not been applied.");
  }
}
