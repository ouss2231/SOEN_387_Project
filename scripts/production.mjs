// Starts or stops the complete containerized service without deleting database or mock-provider history.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const command = process.argv[2];
if (!["up", "stop"].includes(command) || process.argv.length !== 3) throw new Error("Usage: node scripts/production.mjs up|stop");

function run(executable, args) {
  const result = spawnSync(executable, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
if (command === "stop") {
  run("docker", ["compose", "--profile", "production", "stop", "api", "worker", "mock-email"]);
  console.log("Application containers stopped. PostgreSQL and all saved volumes are preserved.");
} else {
  run(process.execPath, ["scripts/init-env.mjs"]);
  run("docker", ["compose", "--profile", "production", "build", "api"]);
  // Pause an existing container deployment before migration; local dev processes must be stopped separately.
  run("docker", ["compose", "--profile", "production", "stop", "api", "worker", "mock-email"]);
  run("docker", ["compose", "up", "-d", "--wait", "db"]);
  run(process.execPath, ["scripts/db.mjs", "migrate"]);
  run("docker", ["compose", "--profile", "setup", "run", "--rm", "--no-deps", "seed"]);
  run("docker", ["compose", "--profile", "production", "up", "-d", "--wait", "api", "worker", "mock-email"]);
  console.log("Production setup is running. Use npm run prod:status to check services and npm run prod:logs to follow JSON logs.");
}
