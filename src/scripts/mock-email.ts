// Runs the separate local email provider; accepted demo messages are saved under ignored tmp/ and never sent externally.

import { loadEnvFile } from "node:process";
import { resolve } from "node:path";
import { createMockEmailProvider, type MockEmailMode } from "../testing/mock-email-provider";
import { createLogger, safeErrorCode } from "../observability/logging";

try { loadEnvFile(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
const mode = process.env.MOCK_EMAIL_MODE ?? "success";
if (!["success", "flaky", "unavailable", "reject", "accept-then-timeout"].includes(mode)) throw new Error("Invalid MOCK_EMAIL_MODE.");
const port = Number(process.env.MOCK_EMAIL_PORT ?? 4001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid MOCK_EMAIL_PORT.");
const host = process.env.MOCK_EMAIL_HOST ?? "127.0.0.1";
if (!["127.0.0.1", "0.0.0.0", "::1"].includes(host)) throw new Error("Invalid MOCK_EMAIL_HOST.");
const log = createLogger("roadbook-mock-email");
const { app } = createMockEmailProvider({ mode: mode as MockEmailMode, statePath: resolve("tmp/mock-email/messages.json") });
const server = app.listen(port, host, (error?: Error) => {
  if (error) { log("error", "server_start_failed", { code: safeErrorCode(error), port }); process.exitCode = 1; return; }
  log("info", "server_started", { host, port, mode, simulated: true });
});
process.once("SIGINT", () => server.close());
process.once("SIGTERM", () => server.close());
