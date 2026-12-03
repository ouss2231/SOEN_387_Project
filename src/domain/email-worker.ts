// Delivers queued emails and decides whether a failure should be retried or referred for human follow-up.

export interface EmailMessage { from: string; to: string[]; subject: string; text: string }
export interface EmailJob {
  eventId: string;
  bookingId: string;
  leaseToken: string;
  attempts: number;
  message: EmailMessage;
  deadline: Date;
  terminalReason?: string;
  correlationId?: string;
}
export interface EmailStore {
  claim(eventId?: string): Promise<EmailJob | null>;
  sent(job: EmailJob, providerMessageId: string): Promise<boolean>;
  failed(job: EmailJob, reason: string, retryInMs: number | null): Promise<boolean>;
}
export interface EmailProvider {
  send(message: EmailMessage, idempotencyKey: string, correlationId?: string): Promise<string>;
}
export class EmailDeliveryError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly retryAfterMs = 0) {
    super(code);
  }
}
export type WorkerLog = (entry: Record<string, unknown>) => void;
export interface EmailWorkerOptions { maxAttempts: number; retryBaseMs: number; retryMaxMs: number }

export class EmailWorker {
  constructor(
    private readonly store: EmailStore,
    private readonly provider: EmailProvider,
    private readonly options: EmailWorkerOptions,
    private readonly log: WorkerLog,
  ) {}

  async processOne(eventId?: string): Promise<boolean> {
    const job = await this.store.claim(eventId);
    if (!job) return false;
    const context = { correlationId: job.correlationId ?? job.eventId, eventId: job.eventId, bookingId: job.bookingId, attempt: job.attempts };
    this.log({ event: "email_claimed", ...context });
    let messageId: string;
    try {
      if (job.terminalReason) throw new EmailDeliveryError(job.terminalReason, false);
      // This key belongs to the durable event, not to this particular attempt.
      messageId = await this.provider.send(job.message, `roadbook-email/${job.eventId}`, context.correlationId);
    } catch (error) {
      // Do not persist arbitrary provider responses: they may contain credentials or personal data.
      const failure = error instanceof EmailDeliveryError ? error : new EmailDeliveryError("UNEXPECTED_PROVIDER_ERROR", true);
      const delay = Math.max(failure.retryAfterMs, Math.min(
        this.options.retryMaxMs, this.options.retryBaseMs * 2 ** Math.max(0, job.attempts - 1),
      ));
      const retry = failure.retryable && job.attempts < this.options.maxAttempts &&
        Date.now() + delay < job.deadline.getTime();
      const saved = await this.store.failed(job, failure.code, retry ? delay : null);
      this.log({ event: saved ? (retry ? "email_retry_scheduled" : "email_failed") : "email_claim_lost",
        ...context, reason: failure.code, ...(retry ? { retryInMs: delay } : { action: "human_follow_up" }) });
      return true;
    }
    // Keep this outside the provider catch. If the DB write fails after acceptance,
    // let the lease expire and retry with the SAME provider key and saved message.
    const saved = await this.store.sent(job, messageId);
    this.log({ event: saved ? "email_sent" : "email_claim_lost", ...context, providerMessageId: messageId });
    return true;
  }
}
