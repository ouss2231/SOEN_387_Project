// Deletes RoadBook's local database and rebuilds its tables and initial accounts for a clean start.

import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const dryRun = process.argv.includes("--dry-run");
if (process.argv.slice(2).some((argument) => argument !== "--dry-run")) {
  throw new Error("Usage: npm run db:reset [-- --dry-run]");
}

console.log(dryRun
  ? "Preview only: no data will be changed."
  : "Resetting RoadBook database data and container mock history. Existing .env credentials are preserved.");

const steps = [
  ["npm", ["run", "db:env"]],
  ["docker", ["compose", "--profile", "production", "--profile", "setup", "down", "--volumes"]],
  ["npm", ["run", "db:up"]],
  ["npm", ["run", "db:migrate"]],
  ["npm", ["run", "db:seed"]],
];
for (const [command, args] of steps) {
  console.log(`${dryRun ? "Would run: " : "Running: "}${command} ${args.join(" ")}`);
  if (dryRun) continue;
  const result = spawnSync(command, args, { cwd: fileURLToPath(root), stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  if (command === "docker") {
    // IDs in the saved workflow state no longer refer to the rebuilt database.
    await rm(new URL("tmp/workflow-state.json", root), { force: true });
  }
}
console.log(dryRun
  ? "The saved workflow state would also be removed."
  : "Reset complete: three initial accounts, no instructors, slots, or bookings. Restart the API and email worker, then reload the browser.");
