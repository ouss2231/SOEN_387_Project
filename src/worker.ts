// Starts the separate email process, polls the durable outbox, and finishes in-flight work on shutdown.

import { setTimeout as sleep } from "node:timers/promises";
import { pool } from "./data/database";
import { PostgresEmailStore } from "./data/email-store";
import { EmailWorker } from "./domain/email-worker";
import { loadEmailConfig } from "./email-config";
import { HttpEmailProvider } from "./integrations/email-provider";
import { createLogger } from "./observability/logging";

const workerLog = createLogger("roadbook-email-worker");
const log = ({ event, ...fields }: Record<string, unknown>) => workerLog(event === "email_failed" || event === "worker_error" ? "error" : "info", String(event), fields);

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--once")) throw new Error("Usage: npm run worker [-- --once]");
  const options = loadEmailConfig();
  const worker = new EmailWorker(new PostgresEmailStore(pool, options), new HttpEmailProvider(options), options, log);
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  log({ event: "worker_started", provider: "mock" });
  try {
    do {
      try {
        const processed = await worker.processOne();
        if (args.includes("--once") && !processed) log({ event: "outbox_empty" });
      } catch (error) {
        // A lost DB connection must not create a fresh key or a new email attempt immediately.
        log({ event: "worker_error", code: "OUTBOX_UNAVAILABLE", action: "retry_after_poll" });
        if (args.includes("--once")) throw error;
      }
      if (args.includes("--once") || stop.signal.aborted) break;
      await sleep(options.pollMs, undefined, { signal: stop.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
    } while (!stop.signal.aborted);
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    log({ event: "worker_stopped" });
  }
}

main().catch((error) => {
  // Only startup validation messages are useful here; never print a provider response or credentials.
  workerLog("error", "worker_exit", { message: error instanceof Error &&
    /^(EMAIL_|Usage:)/.test(error.message) ? error.message : "Worker failed; check configuration, migrations, and database availability." });
  process.exitCode = 1;
}).finally(() => pool.end());
