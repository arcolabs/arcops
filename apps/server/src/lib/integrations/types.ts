// src/lib/integrations/types.ts
//
// Shared provider-interface types (P1 design §3). Every provider = an
// interface + N implementations + a `doctor` health-check verb. Implementations
// are constructed from a `site_integrations` row: encrypted_config -> decrypt
// -> per-provider zod parse (config-schemas.ts) -> provider instance.
//
// Deviations from the §3.1 sketch (kept minimal, noted in the S8b PR):
// - OutboundEmail gains `headers` — the live CF reply path sets
//   In-Reply-To/References and Resend supports the same, so threading needs
//   it on the seam.
// - verifyDomain may throw IntegrationError('verify_domain_not_supported') —
//   the domain-create/verify flow is a Resend concept; Cloudflare Email
//   Service has no equivalent.

export interface IntegrationHandle {
  orgId: string;
  siteId: number | null; // org-level provider = null
  provider: string;
  config: unknown; // after the provider-specific zod parse
}

export interface HealthResult {
  status: 'ok' | 'fail' | 'unknown';
  checkedAt: Date;
  error?: string;
  detail?: Record<string, unknown>;
}

export interface OutboundEmail {
  from: string; // verified sending address
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  headers?: Record<string, string>; // threading (In-Reply-To / References)
  attachments?: { filename: string; content: Buffer | string; contentType?: string }[];
}

export type EmailSendOptions = {
  // Provider request idempotency. Resend supports this natively; providers
  // without that contract ignore it and must classify ambiguous outcomes.
  idempotencyKey?: string;
};

export type EmailSendOutcome = 'not_accepted' | 'unknown';

export type EmailRecipientSummary = {
  expected: number;
  delivered: number;
  queued: number;
  permanentBounces: number;
};

export type EmailSendResult = {
  messageId: string;
  providerEventStatus?: 'delivered' | 'bounced';
  recipientSummary?: EmailRecipientSummary;
};

export type InboxDeliveryProvider = 'resend' | 'cloudflare_email' | 'telegram' | 'discord';

export type EmailSendEvidence = {
  // A provider-generated id proves the request crossed its acceptance
  // boundary even when the recipient outcome is still ambiguous.
  providerMessageId?: string;
  // Counts only: never retain recipient addresses from provider responses in
  // cross-cutting errors or audit metadata.
  recipientSummary?: EmailRecipientSummary;
  // Upstream retry hint (e.g. Telegram 429 retry_after in milliseconds).
  retryAfterMs?: number;
};

// Carries the one distinction a durable queue cannot infer from a generic
// Error: is a retry known-safe, or might the provider already have accepted
// the message? `unknown` must never be retried automatically.
export class EmailSendError extends Error {
  constructor(
    public readonly provider: InboxDeliveryProvider,
    public readonly code: string,
    message: string,
    public readonly outcome: EmailSendOutcome,
    public readonly retryable: boolean,
    public readonly evidence?: EmailSendEvidence,
  ) {
    super(message);
    this.name = 'EmailSendError';
  }
}

export interface InboundEmail {
  threadKey: string; // message-id / stable fallback, for thread merge + dedup
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: {
    filename: string;
    url?: string;
    content?: Buffer;
    contentType?: string;
    contentId?: string;
    inline?: boolean;
    // Set when the attachment existed at the provider but its bytes could
    // not be carried (fetch_failed / oversized by policy). The record must
    // still reach the inbox so "attachment lost" is distinguishable from
    // "mail had no attachment".
    attachmentError?: 'fetch_failed' | 'oversized' | 'upload_failed';
  }[];
  inReplyTo?: string;
  references?: string[];
  headers?: Record<string, string>;
  receivedAt: Date;
  providerMessageId?: string;
}

// Thrown by parseInboundWebhook when the signature/timestamp check fails.
// Callers map this to 401 — a bad signature is not a retryable 5xx.
export class VerifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerifyError';
  }
}

// Structured failure for a provider operation that cannot work at all
// (unsupported verb, unusable config). `code` is stable for API mapping.
export class IntegrationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'IntegrationError';
  }
}

export interface EmailProvider {
  readonly provider: 'resend' | 'cloudflare_email';
  send(msg: OutboundEmail, options?: EmailSendOptions): Promise<EmailSendResult>;
  // Sending-domain DNS verification: Resend create-domain -> DNS records ->
  // poll verify. Cloudflare throws IntegrationError('verify_domain_not_supported').
  verifyDomain(domain: string): Promise<{
    status: 'pending' | 'verified' | 'failed';
    dnsRecords?: { type: string; name: string; value: string }[];
  }>;
  // Inbound webhook: verify signature + parse to canonical InboundEmail.
  // A signature failure throws VerifyError, never a parsed email.
  parseInboundWebhook(
    rawBody: string | Buffer,
    headers: Record<string, string>,
  ): Promise<InboundEmail>;
  doctor(): Promise<HealthResult>;
}
