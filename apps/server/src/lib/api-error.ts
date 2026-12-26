import type { NextApiResponse } from '@/lib/http-types';

// Structured API error contract for write / side-effect paths.
//
// Every error response from the in-scope paths (inbox send/reply/draft,
// action execution, attribution backfill) uses this envelope so clients -
// the quay CLI and the execution agents behind it - can self-diagnose
// instead of staring at an opaque 5xx:
//
//   { error: { code: string, message: string, detail?: object } }
//
// - `code`   machine-readable + stable; agents branch on it.
// - `message` human-readable prose (curated, safe to show).
// - `detail`  structured diagnostics when code+message aren't enough to act
//             on - e.g. the upstream Cloudflare reject reason, or which
//             recipient address was invalid.
//
// The keystone case (KEH-84): `quay inbox send` against a misconfigured
// outbound (sunor.cc) used to return a bare 502 while the server log held
// the exact reason `cf_send_failed: email.sending.error.email.invalid`.
// That reason now rides in `detail.upstream`.
//
// Why upstream failures map to 500, not 502/504 (KEH-110): Cloudflare's
// proxy intercepts origin 502/504 and swaps in its own error page, so the
// JSON envelope never reaches the client - the agent sees CF's bare
// "error code: 502" text and cannot branch on `error.code`. A 500 passes
// through untouched. Reachability wins over semantic purity: agents branch
// on `error.code` in the body, never on the HTTP status. Do NOT "fix" the
// upstream-failure statuses below back to 502/504.
//
// Scope: error surface only. Success-path JSON is untouched, and business
// logic in the libs is unchanged - they keep throwing plain `Error('code')`
// / `Error('prefix:reason')` (so the action executor, which flattens to
// `err.message`, still preserves the reason). This module rehydrates that
// into the envelope at the API boundary.

export type ApiErrorDetail = Record<string, unknown>;

export class ApiError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly detail?: ApiErrorDetail;
  readonly headers?: Record<string, string>;

  constructor(opts: {
    code: string;
    message: string;
    httpStatus: number;
    detail?: ApiErrorDetail;
    // Optional response headers (e.g. Retry-After on idempotency_in_progress).
    // Set on `res` by sendApiError before the body is written.
    headers?: Record<string, string>;
  }) {
    super(opts.message);
    this.name = 'ApiError';
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
    this.detail = opts.detail;
    this.headers = opts.headers;
  }
}

export type ApiErrorEnvelope = {
  error: { code: string; message: string; detail?: ApiErrorDetail };
};

type ApiErrorBoundaryOptions = {
  fallbackCode?: string;
  logLabel?: string;
  logContext?: (req: any) => Record<string, unknown>;
};

function apiErrorBody(err: ApiError): ApiErrorEnvelope {
  const body: ApiErrorEnvelope = { error: { code: err.code, message: err.message } };
  if (err.detail !== undefined) body.error.detail = err.detail;
  return body;
}

// Exact-match codes thrown by lib/inbox.ts and the agent-ops tools. The
// message string is the throw payload; `code` is what the client sees (kept
// stable/snake_case even when the throw payload is prose-y like
// 'reply body is empty').
const EXACT_MAP: Record<string, { code: string; httpStatus: number; message: string }> = {
  rate_limit_exceeded: {
    code: 'rate_limit_exceeded',
    httpStatus: 429,
    message: 'Email rate limit exceeded. Try again shortly.',
  },
  site_not_found: { code: 'site_not_found', httpStatus: 404, message: 'Site not found.' },
  thread_not_found: {
    code: 'thread_not_found',
    httpStatus: 404,
    message: 'Inbox thread not found.',
  },
  draft_already_sent: {
    code: 'draft_already_sent',
    httpStatus: 409,
    message:
      'Draft was already sent. Retry with the same Idempotency-Key to retrieve the original result.',
  },
  no_recipients: { code: 'no_recipients', httpStatus: 400, message: 'No recipients specified.' },
  too_many_recipients: {
    code: 'too_many_recipients',
    httpStatus: 400,
    message: 'Too many recipients (max 10 across To and Cc).',
  },
  subject_required: { code: 'subject_required', httpStatus: 400, message: 'Subject is required.' },
  body_required: { code: 'body_required', httpStatus: 400, message: 'Email body is required.' },
  'reply body is empty': {
    code: 'body_required',
    httpStatus: 400,
    message: 'Email body is required.',
  },
  payload_too_large: {
    code: 'payload_too_large',
    httpStatus: 413,
    message: 'Email payload (body + attachments) is too large.',
  },
  invalid_from_local_part: {
    code: 'invalid_from_local_part',
    httpStatus: 400,
    message: 'Invalid "from" local part.',
  },
  cf_email_site_creds_incomplete: {
    code: 'cf_email_site_creds_incomplete',
    httpStatus: 503,
    message:
      'Cloudflare email credentials for this site are incomplete - both account id and API token are required.',
  },
  cf_email_creds_not_configured: {
    code: 'cf_email_creds_not_configured',
    httpStatus: 503,
    message: 'Cloudflare email sending is not configured for this site.',
  },
  email_provider_reconnect_required: {
    code: 'email_provider_reconnect_required',
    httpStatus: 503,
    message:
      "The site's email provider connection needs reauthorization. Reconnect it in Workspace Settings → Integrations → Email.",
  },
  lark_review_post_failed: {
    code: 'lark_review_post_failed',
    httpStatus: 500,
    message: 'Lark rejected the weekly review card.',
  },
};

function truncate(raw: string, max = 500): string {
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
}

// Rehydrate a string-coded error (thrown by the libs / executor) into a
// structured ApiError. `fallbackCode` labels truly-unmapped internal
// failures - 'action_failed' when the error came out of action execution,
// 'internal_error' otherwise.
export function toApiError(err: unknown, fallbackCode = 'internal_error'): ApiError {
  const msg = err instanceof Error ? err.message : String(err);
  const rawDetail = { error: truncate(msg) };

  // Exact-match codes first - a few inbox codes share a prefix with the
  // action-payload codes below (e.g. `payload_too_large` is an inbox 413,
  // NOT an action-payload 400), so exact wins over prefix.
  const exact = EXACT_MAP[msg];
  if (exact) {
    return new ApiError({ code: exact.code, httpStatus: exact.httpStatus, message: exact.message });
  }

  // Upstream Cloudflare reject - the keystone case. The real CF reason
  // (e.g. email.sending.error.email.invalid) rides in detail.upstream.
  // 500 (not 502): see the file-head note - CF swallows a 502 body.
  if (msg.startsWith('cf_send_failed:')) {
    return new ApiError({
      code: 'cf_send_failed',
      httpStatus: 500,
      message: 'Cloudflare rejected the outbound email.',
      detail: { upstream: msg.slice('cf_send_failed:'.length).trim() },
    });
  }
  // S8b: same shape for the Resend provider seam.
  if (msg.startsWith('resend_send_failed:')) {
    return new ApiError({
      code: 'resend_send_failed',
      httpStatus: 500,
      message: 'Resend rejected the outbound email.',
      detail: { upstream: msg.slice('resend_send_failed:'.length).trim() },
    });
  }
  // S8b: a site_integrations row that cannot be decrypted/parsed. 503 (a
  // config/ops problem, not a client problem); never falls back silently.
  if (msg.startsWith('integration_config_')) {
    return new ApiError({
      code: 'integration_config_invalid',
      httpStatus: 503,
      message: 'Email integration config for this site is invalid or unreadable.',
      detail: { upstream: truncate(msg) },
    });
  }
  // Action executor rate limits: rate_limited:action:<type> /
  // rate_limited:email_reply_site:<id> / rate_limited:email_reply_thread:<id>
  if (msg.startsWith('rate_limited:')) {
    return new ApiError({
      code: 'rate_limited',
      httpStatus: 429,
      message: 'Rate limit reached.',
      detail: { scope: msg.slice('rate_limited:'.length).trim() },
    });
  }
  if (msg.startsWith('invalid_recipient:')) {
    return new ApiError({
      code: 'invalid_recipient',
      httpStatus: 400,
      message: 'A recipient address is invalid.',
      detail: { recipient: msg.slice('invalid_recipient:'.length).trim() },
    });
  }
  if (msg.startsWith('invalid_cc:')) {
    return new ApiError({
      code: 'invalid_cc',
      httpStatus: 400,
      message: 'A cc address is invalid.',
      detail: { recipient: msg.slice('invalid_cc:'.length).trim() },
    });
  }
  // Action payload validation (payload_must_be_object / payload_<key>_required
  // / payload_<key>_must_be_string) - a param problem, not a 5xx. NOTE:
  // inbox's `payload_too_large` is exact-matched above to 413, so it never
  // reaches this branch despite sharing the `payload_` prefix.
  if (msg.startsWith('payload_')) {
    return new ApiError({
      code: 'invalid_payload',
      httpStatus: 400,
      message: 'Action payload validation failed.',
      detail: rawDetail,
    });
  }
  if (msg.startsWith('unknown_action_type:')) {
    return new ApiError({
      code: 'unknown_action_type',
      httpStatus: 400,
      message: 'Unknown action type.',
      detail: { action_type: msg.slice('unknown_action_type:'.length).trim() },
    });
  }
  if (msg.startsWith('invalid_status:')) {
    return new ApiError({
      code: 'invalid_status',
      httpStatus: 400,
      message: 'Invalid context node status.',
      detail: { status: msg.slice('invalid_status:'.length).trim() },
    });
  }

  // Unmapped. The real reason still rides in detail.error so agents can
  // self-diagnose; `message` stays curated. 500 because we don't know what
  // it is - but it is NOT an opaque 502: code + detail are present.
  return new ApiError({
    code: fallbackCode,
    httpStatus: 500,
    message:
      fallbackCode === 'action_failed' ? 'Action execution failed.' : 'Internal server error.',
    detail: rawDetail,
  });
}

// Serialize an error to the envelope and end the response.
//
// - If `err` is already an ApiError (handler threw/constructed it directly),
//   use it verbatim.
// - Otherwise classify via toApiError (string-coded lib/executor errors).
//
// 5xx (and 503) are logged server-side with the ORIGINAL error object (so
// the stack survives) + caller context. 4xx are client errors - no log.
export function sendApiError(
  res: NextApiResponse,
  err: unknown,
  opts?: {
    logLabel?: string;
    fallbackCode?: string;
    logContext?: Record<string, unknown>;
  },
): void {
  const apiErr = err instanceof ApiError ? err : toApiError(err, opts?.fallbackCode);
  if (apiErr.httpStatus >= 500) {
    const label = opts?.logLabel ?? 'api';
    const ctx = opts?.logContext ? ` ${JSON.stringify(opts.logContext)}` : '';
    console.error(`[${label}] ${apiErr.code} (${apiErr.httpStatus}): ${apiErr.message}${ctx}`, err);
  }
  if (apiErr.headers) {
    for (const [k, v] of Object.entries(apiErr.headers)) res.setHeader(k, v);
  }
  res.status(apiErr.httpStatus).json(apiErrorBody(apiErr));
}

// Keep the whole API handler inside an error boundary. Individual handlers
// still use ApiError for expected 4xx and toApiError for known upstream
// failures, while this catches DB/executor/parser failures that occur before
// (or outside) a route-local try/catch. This prevents Next's default 5xx
// response from leaking outside the structured contract.
export function withApiErrorBoundary(
  handler: (req: any, res: NextApiResponse) => Promise<unknown> | unknown,
  opts: ApiErrorBoundaryOptions = {},
) {
  return async (req: any, res: NextApiResponse) => {
    try {
      return await handler(req, res);
    } catch (err) {
      if (res.headersSent) {
        console.error(`[${opts.logLabel ?? 'api'}] error after response started:`, err);
        return;
      }
      return sendApiError(res, err, {
        fallbackCode: opts.fallbackCode ?? 'internal',
        logLabel: opts.logLabel,
        logContext: opts.logContext?.(req),
      });
    }
  };
}

// ─── Read-path structured errors (C4 / KEH-118) ─────────────────────────
//
// Write / side-effect paths above classify THROWN lib errors via toApiError.
// Read paths (GET handlers, the auth middleware) construct errors inline -
// bad param, not-found, method-not-allowed, auth - so these emit the same
// { error: { code, message, detail? } } envelope directly, without a throw.
// `detail` carries the diagnostic an agent needs to self-correct (which id,
// which scope was needed, which methods are allowed). The CLI (api.ts) handles
// both this envelope and the legacy bare-string `{ error: '...' }`, so
// migrating read paths to the envelope is safe and additive.
//
// Codes reuse the EXACT_MAP entries where they overlap (site_not_found,
// thread_not_found) so a client sees the same code whether the error was
// thrown by a lib or constructed inline in a read path.

export function jsonError(
  res: NextApiResponse,
  opts: { code: string; message: string; httpStatus: number; detail?: ApiErrorDetail },
): void {
  const body: ApiErrorEnvelope = { error: { code: opts.code, message: opts.message } };
  if (opts.detail !== undefined) body.error.detail = opts.detail;
  res.status(opts.httpStatus).json(body);
}

export function methodNotAllowed(res: NextApiResponse, allowed: string[] = ['GET']): void {
  res.setHeader('Allow', allowed.join(', '));
  jsonError(res, {
    code: 'method_not_allowed',
    message: 'Method not allowed.',
    httpStatus: 405,
    detail: { allowed },
  });
}

export function siteNotFound(res: NextApiResponse, siteId?: number | string): void {
  jsonError(res, {
    code: 'site_not_found',
    message: 'Site not found.',
    httpStatus: 404,
    detail: siteId != null ? { site_id: siteId } : undefined,
  });
}

export function threadNotFound(res: NextApiResponse, threadId?: number | string): void {
  jsonError(res, {
    code: 'thread_not_found',
    message: 'Inbox thread not found.',
    httpStatus: 404,
    detail: threadId != null ? { thread_id: threadId } : undefined,
  });
}

export function badRequest(
  res: NextApiResponse,
  opts: { code: string; message: string; detail?: ApiErrorDetail },
): void {
  jsonError(res, { ...opts, httpStatus: 400 });
}
