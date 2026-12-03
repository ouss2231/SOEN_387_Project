// Prepares private .env configuration, generating missing credentials while preserving existing values.

import { randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";

const root = new URL("../", import.meta.url);
const template = await readFile(new URL(".env.example", root), "utf8");
const path = new URL(".env", root);
let contents;
let exists = true;
try {
  contents = await readFile(path, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  contents = template;
  exists = false;
}

const values = parseEnv(contents);
const defaults = {
  POSTGRES_PASSWORD: randomBytes(32).toString("hex"),
  JWT_SECRET: randomBytes(32).toString("hex"),
  INITIAL_LEARNER_EMAIL: "learner@roadbook.test",
  INITIAL_LEARNER_PASSWORD: randomBytes(16).toString("hex"),
  INITIAL_LEARNER_B_EMAIL: "learner-b@roadbook.test",
  INITIAL_LEARNER_B_PASSWORD: randomBytes(16).toString("hex"),
  INITIAL_ADMIN_EMAIL: "admin@roadbook.test",
  INITIAL_ADMIN_PASSWORD: randomBytes(16).toString("hex"),
};
for (const [key, value] of Object.entries(defaults)) {
  if (values[key]) continue;
  const pattern = new RegExp(`^(?:export\\s+)?${key}\\s*=.*$`, "m");
  if (pattern.test(contents)) contents = contents.replace(pattern, `${key}=${value}`);
  else contents += `${contents.endsWith("\n") ? "" : "\n"}${key}=${value}\n`;
}

await writeFile(path, contents, { flag: exists ? "w" : "wx", mode: 0o600 });
await chmod(path, 0o600);
console.log("Private .env is ready. Existing nonempty credentials were preserved; missing values were generated.");
