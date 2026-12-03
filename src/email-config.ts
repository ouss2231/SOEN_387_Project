// Validates the email worker's local mock URL, sender, timeout, lease, and retry settings.

import "./config";

function integer(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be between ${min} and ${max}.`);
  return value;
}

export function loadEmailConfig() {
  const mockUrl = new URL(process.env.EMAIL_MOCK_URL ?? "http://127.0.0.1:4001");
  if (mockUrl.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]", "mock-email"].includes(mockUrl.hostname) || mockUrl.username || mockUrl.password ||
      mockUrl.pathname !== "/" || mockUrl.search || mockUrl.hash) {
    throw new Error("EMAIL_MOCK_URL must be a local HTTP origin (localhost or the Compose mock-email service).");
  }
  const from = process.env.EMAIL_FROM ?? "RoadBook <notifications@roadbook.test>";
  if (from.length > 320 || /[\r\n]/.test(from) || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(from) &&
      !/^[^<>]+ <[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$/.test(from)) {
    throw new Error("EMAIL_FROM must be a sender address, optionally with a display name.");
  }
  const timeoutMs = integer("EMAIL_TIMEOUT_MS", 5000, 100, 30000);
  const leaseMs = integer("EMAIL_LEASE_MS", 30000, 1000, 120000);
  if (leaseMs < timeoutMs + 5000) throw new Error("EMAIL_LEASE_MS must exceed EMAIL_TIMEOUT_MS by at least 5000.");
  const retryBaseMs = integer("EMAIL_RETRY_BASE_MS", 5000, 100, 300000);
  const retryMaxMs = integer("EMAIL_RETRY_MAX_MS", 300000, retryBaseMs, 3600000);
  return {
    from, timeoutMs, leaseMs, retryBaseMs, retryMaxMs,
    // Stop automatic retries before the mock's 24-hour duplicate-prevention window expires.
    retryWindowMs: 23 * 60 * 60 * 1000,
    maxAttempts: integer("EMAIL_MAX_ATTEMPTS", 5, 1, 10),
    pollMs: integer("EMAIL_POLL_MS", 1000, 100, 60000),
    endpoint: new URL("/emails", mockUrl).href,
    // Another mock instance may have a different duplicate-prevention history.
    providerScope: `mock:${mockUrl.origin}`,
  };
}
