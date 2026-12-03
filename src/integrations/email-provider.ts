// Sends the saved message to the separate mock email service over HTTP, with a timeout and stable idempotency key.

import { EmailDeliveryError, type EmailMessage, type EmailProvider } from "../domain/email-worker";
import { randomUUID } from "node:crypto";

export interface HttpEmailOptions { endpoint: string; timeoutMs: number }

export class HttpEmailProvider implements EmailProvider {
  constructor(private readonly options: HttpEmailOptions) {}

  async send(message: EmailMessage, idempotencyKey: string, correlationId = randomUUID()): Promise<string> {
    try {
      const response = await fetch(this.options.endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(this.options.timeoutMs),
        headers: { "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey, "X-Request-ID": correlationId },
        // Keep serialization stable even after PostgreSQL JSONB reorders object keys.
        body: JSON.stringify({ from: message.from, to: message.to, subject: message.subject, text: message.text }),
      });
      const body = await response.json().catch(() => null) as { id?: unknown } | null;
      if (!response.ok) {
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        const header = response.headers.get("retry-after");
        const seconds = header === null ? NaN : Number(header);
        const retryAfterMs = header === null ? 0 : Math.max(0,
          Number.isFinite(seconds) ? seconds * 1000 : (Date.parse(header) - Date.now()) || 0);
        throw new EmailDeliveryError(`PROVIDER_HTTP_${response.status}`, retryable, retryAfterMs);
      }
      if (typeof body?.id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(body.id)) {
        throw new EmailDeliveryError("INVALID_PROVIDER_RESPONSE", true);
      }
      return body.id;
    } catch (error) {
      if (error instanceof EmailDeliveryError) throw error;
      const name = (error as Error)?.name;
      throw new EmailDeliveryError(name === "TimeoutError" || name === "AbortError" ? "PROVIDER_TIMEOUT" : "PROVIDER_NETWORK_ERROR", true);
    }
  }
}
