// Loads private configuration and validates the server port, database settings, and JWT signing key.

import { loadEnvFile } from "node:process";

try {
  loadEnvFile();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}

function portFromEnvironment(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535.`);
  }
  return value;
}

const password = process.env.POSTGRES_PASSWORD;
if (!password) {
  throw new Error("POSTGRES_PASSWORD is required. Run npm run db:env or export it.");
}

const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || !/^[a-f0-9]{64}$/i.test(jwtSecret)) {
  throw new Error("JWT_SECRET must contain 64 hexadecimal characters. Run npm run db:env.");
}

export const config = {
  jwtSecret,
  port: portFromEnvironment("PORT", 3000),
  database: {
    host: process.env.POSTGRES_HOST ?? "127.0.0.1",
    port: portFromEnvironment("POSTGRES_PORT", 5433),
    database: process.env.POSTGRES_DB ?? "roadbook",
    user: process.env.POSTGRES_USER ?? "roadbook",
    password,
  },
};
