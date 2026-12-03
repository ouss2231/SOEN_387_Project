// Connects the application's dependencies, starts the API server, and closes it cleanly on shutdown.

import { createApp } from "./app";
import { config } from "./config";
import { pool } from "./data/database";
import { PostgresLessonSlotRepository } from "./data/lesson-slot-repository";
import { LessonSlotService } from "./domain/lesson-slots";
import { PostgresUserRepository } from "./data/user-repository";
import { AuthService } from "./domain/auth";
import { ScryptPasswordHasher } from "./security/passwords";
import { JwtTokenProvider } from "./security/tokens";
import { SchedulingService } from "./domain/scheduling";
import { PostgresSchedulingStore } from "./data/scheduling-store";
import { PostgresReadinessCheck } from "./data/readiness-check";
import { createLogger, safeErrorCode } from "./observability/logging";

const service = new LessonSlotService(new PostgresLessonSlotRepository(pool));
const tokens = new JwtTokenProvider(config.jwtSecret);
const auth = new AuthService(new PostgresUserRepository(pool), new ScryptPasswordHasher(), tokens);
const scheduling = new SchedulingService(new PostgresSchedulingStore(pool));
const app = createApp(service, auth, tokens, scheduling, { readiness: new PostgresReadinessCheck(pool) });
const port = config.port;
const log = createLogger("roadbook-api");

const server = app.listen(port, (error?: Error) => {
  if (error) {
    log("error", "server_start_failed", { code: safeErrorCode(error), port });
    process.exitCode = 1;
    void pool.end();
    return;
  }
  log("info", "server_started", { port, environment: process.env.NODE_ENV ?? "development" });
});
server.requestTimeout = 15000;
server.headersTimeout = 10000;

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  log("info", "server_stopping");
  const deadline = setTimeout(() => {
    log("error", "shutdown_timeout");
    server.closeAllConnections();
    process.exitCode = 1;
  }, 10000);
  deadline.unref();
  server.close((error) => {
    clearTimeout(deadline);
    if (error) process.exitCode = 1;
    void pool.end().then(() => log("info", "server_stopped")).catch(() => { process.exitCode = 1; });
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
