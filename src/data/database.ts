// Configures reusable PostgreSQL connections, query timeouts, and idle-connection error handling.

import { Pool } from "pg";
import { config } from "../config";
import { createLogger, safeErrorCode } from "../observability/logging";

// Reuse a small pool rather than opening a new connection for every HTTP request.
export const pool = new Pool({
  ...config.database,
  max: 10,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 10000,
  statement_timeout: 5000,
  query_timeout: 6000,
});

// pg emits this event if an idle connection is lost (for example, on DB restart).
pool.on("error", (error) => {
  createLogger("roadbook-database")("error", "idle_connection_failed", { code: safeErrorCode(error) });
});
