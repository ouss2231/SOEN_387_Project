// Provides a separate mock email HTTP service with duplicate prevention and controllable failures for integration checks.

import express from "express";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EmailMessage } from "../domain/email-worker";
import { createLogger, type LogSink } from "../observability/logging";
import { requestLogging } from "../interface/request-logging";

export type MockEmailMode = "success" | "flaky" | "unavailable" | "reject" | "accept-then-timeout";
interface SavedMessage { id: string; key: string; message: EmailMessage; acceptedAt: string; fingerprint: string }
export interface MockEmailOptions { mode?: MockEmailMode; failFirst?: number; delayMs?: number; statePath?: string; log?: LogSink }

export function createMockEmailProvider(options: MockEmailOptions = {}) {
  const app = express();
  const mode = options.mode ?? "success";
  const attempts = new Map<string, number>();
  const messages = new Map<string, SavedMessage>();
  if (options.statePath && existsSync(options.statePath)) {
    for (const saved of JSON.parse(readFileSync(options.statePath, "utf8")) as SavedMessage[]) messages.set(saved.key, saved);
  }
  const save = () => {
    if (!options.statePath) return;
    mkdirSync(dirname(options.statePath), { recursive: true });
    writeFileSync(`${options.statePath}.new`, JSON.stringify([...messages.values()]), { mode: 0o600 });
    renameSync(`${options.statePath}.new`, options.statePath);
  };
  app.disable("x-powered-by");
  app.use(requestLogging(createLogger("roadbook-mock-email", options.log)));
  app.use(express.json({ limit: "32kb" }));
  app.get("/health/live", (_request, response) => response.json({ service: "roadbook-mock-email", status: "ok", mode }));
  app.get("/messages", (_request, response) => response.json({ items: [...messages.values()].map(({ fingerprint, ...value }) => value) }));
  app.post("/emails", (request, response) => {
    const key = request.get("Idempotency-Key");
    const value = request.body as EmailMessage | undefined;
    if (!key || !value || typeof value.from !== "string" || typeof value.subject !== "string" ||
        typeof value.text !== "string" || !Array.isArray(value.to) || value.to.length !== 1 ||
        typeof value.to[0] !== "string") {
      response.status(422).json({ name: "validation_error" }); return;
    }
    const fingerprint = JSON.stringify({ from: value.from, to: value.to, subject: value.subject, text: value.text });
    const existing = messages.get(key);
    if (existing && Date.now() - Date.parse(existing.acceptedAt) < 24 * 60 * 60 * 1000) {
      if (existing.fingerprint !== fingerprint) response.status(409).json({ name: "invalid_idempotent_request" });
      else response.json({ id: existing.id });
      return;
    }
    const count = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, count);
    if (mode === "unavailable" || mode === "flaky" && count <= (options.failFirst ?? 1)) {
      response.status(503).json({ name: "application_error" }); return;
    }
    if (mode === "reject") { response.status(422).json({ name: "validation_error" }); return; }
    const message: SavedMessage = { id: randomUUID(), key, message: value, acceptedAt: new Date().toISOString(), fingerprint };
    messages.set(key, message);
    try { save(); } catch {
      messages.delete(key);
      response.status(503).json({ name: "application_error" }); return;
    }
    // Simulates acceptance followed by a lost response; the next same-key request returns the saved ID.
    if (mode === "accept-then-timeout") {
      const timer = setTimeout(() => { if (!response.destroyed) response.json({ id: message.id }); }, options.delayMs ?? 10000);
      response.once("close", () => clearTimeout(timer));
    } else response.json({ id: message.id });
  });
  app.use((_request, response) => response.status(404).json({ name: "not_found" }));
  const handleError: express.ErrorRequestHandler = (_error, _request, response, _next) => {
    response.status(400).json({ name: "validation_error" });
  };
  app.use(handleError);
  return { app, messages, attempts };
}
