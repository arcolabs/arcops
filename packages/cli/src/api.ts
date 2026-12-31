import { assertSafeTokenTarget } from './config';

// ARCOPS_TIMEOUT_MS is canonical; QUAY_TIMEOUT_MS read as one-version compat.
const DEFAULT_TIMEOUT_MS = Number(process.env.ARCOPS_TIMEOUT_MS ?? process.env.QUAY_TIMEOUT_MS ?? 30_000);

// Error kinds the CLI distinguishes for rendering + agent consumption.
//  - 'api':       server returned a structured error envelope (S1 contract)
//  - 'intercept': non-JSON / redirected response - endpoint drift, version
//                 mismatch, or a proxy (Cloudflare) intercepted the request
//  - 'timeout':   fetch exceeded ARCOPS_TIMEOUT_MS
//  - 'network':   fetch threw (DNS, connection refused, TLS, ...)
//  - 'parse':     response was JSON-shaped but failed JSON.parse
export type ApiErrorKind = 'api' | 'intercept' | 'timeout' | 'network' | 'parse';

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly code?: string;      // server error.code from the S1 envelope
  readonly detail?: unknown;   // server error.detail from the S1 envelope
  readonly body?: unknown;

  constructor(
    public status: number,
    message: string,
    opts: { kind?: ApiErrorKind; code?: string; detail?: unknown; body?: unknown } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.kind = opts.kind ?? 'api';
    this.code = opts.code;
    this.detail = opts.detail;
    this.body = opts.body;
  }
}

type Opts = {
  api: string;
  token: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  body?: unknown;
  timeoutMs?: number;
  query?: Record<string, string | number | undefined>;
  // C1/KEH-116: when set, sent as the `Idempotency-Key` header so the server
  // can dedupe retries of the same logical write (email send/reply/draft send)
  // instead of dispatching a second side effect. Read verbs ignore this.
  idempotencyKey?: string;
  // KEH-270: explicit opt-in to transient-network retry for a NON-GET request.
  // Only set this when repeating the request is provably side-effect-safe
  // (e.g. mark-read: marking an already-read thread read again is a no-op).
  // Send-class writes (reply / send / draft send) must NOT set this - their
  // KEH-164 recovery owns retry semantics via Idempotency-Key.
  retryable?: boolean;
};

// KEH-270: transient network failures (socket reset, DNS blip, TLS reset)
// must not masquerade as service failures. Bounded retry: at most 3 attempts,
// exponential backoff 250ms -> 500ms (jittered), so a success on the last
// attempt adds <=750ms of latency. Retry whitelist is GET-only by default;
// non-GET requires the explicit `retryable` opt-in above.
const RETRY_MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 250;

function isRetryableFetchThrow(err: Error): boolean {
  // TimeoutError = our own AbortSignal budget burned (default 30s) - retrying
  // would multiply the caller's wait, and a server that slow is not a "blip".
  // AbortError = deliberately cancelled. Everything else fetch throws is a
  // socket-level failure (undici surfaces it as TypeError 'fetch failed' with
  // the OS code on err.cause - ECONNRESET / ETIMEDOUT / EAI_AGAIN / ...).
  return err.name !== 'TimeoutError' && err.name !== 'AbortError';
}

function causeCode(err: unknown): string | undefined {
  // undici: single-address failures put the OS code on cause.code; connect
  // failures across multiple addresses use an AggregateError without .code.
  const c = (err as { cause?: unknown }).cause;
  if (!c || typeof c !== 'object') return undefined;
  const code = (c as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  const errs = (c as { errors?: unknown }).errors;
  if (Array.isArray(errs)) {
    const first = errs.find((e) => e && typeof (e as { code?: unknown }).code === 'string');
    if (first) return (first as { code: string }).code;
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function throwApiErrorFromResponse(res: Response, text: string, ctype: string): Promise<never> {
  // One fact per field (KEH-177): the human-readable message carries only
  // the readable cause. The HTTP status already lives on ApiError.status,
  // the server code on ApiError.code, and the request-id is folded into
  // detail below — the message must not re-prefix any of them.
  let errMsg = `Request failed with status ${res.status}.`;
  let body: unknown;
  let code: string | undefined;
  let detailObj: unknown;
  const reqId = res.headers.get('x-request-id') ?? res.headers.get('cf-ray');
  if (ctype.includes('application/json') && text) {
    try {
      body = JSON.parse(text);
      const j = body as Record<string, unknown>;
      if (j.error && typeof j.error === 'object' && typeof (j.error as { code?: unknown }).code === 'string') {
        // Structured error contract from the server (S1 / KEH-88):
        //   { error: { code, message, detail? } }
        // Preserve code + detail verbatim for agent consumption; the
        // message is the server's human-readable text, folded with the
        // most actionable upstream diagnostic when present. e.g.:
        //   Cloudflare rejected the outbound email. (upstream: email.sending.error.email.invalid)
        const ee = j.error as { code: string; message?: string; detail?: Record<string, unknown> };
        code = ee.code;
        detailObj = ee.detail;
        errMsg = ee.message || ee.code;
        if (ee.detail) {
          const upstream = ee.detail.upstream;
          const raw = ee.detail.error;
          const safetyFlags = Array.isArray(ee.detail.safety_flags)
            ? ee.detail.safety_flags.filter((f): f is string => typeof f === 'string')
            : [];
          if (typeof upstream === 'string') errMsg += ` (upstream: ${upstream})`;
          else if (typeof raw === 'string') errMsg += ` (${raw.slice(0, 160)})`;
          if (safetyFlags.length > 0) errMsg += ` (safety_flags: ${safetyFlags.join(', ')})`;
        }
      } else if (typeof j.error === 'string') {
        errMsg = j.error;
      } else if (typeof j.message === 'string') {
        errMsg = j.message;
      } else {
        errMsg = text.slice(0, 200);
      }
    } catch {
      errMsg = text.slice(0, 200);
    }
  } else if (text) {
    // Non-JSON error body (often a Next.js HTML 500 page or a CF intercept).
    // Strip tags/whitespace so the snippet is readable.
    errMsg = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  if (reqId) {
    // Request-id belongs to detail, not the message, so the JSON envelope
    // keeps one fact per field. TTY rendering re-appends it (emitError).
    detailObj = {
      ...(typeof detailObj === 'object' && detailObj !== null ? detailObj as Record<string, unknown> : {}),
      request_id: reqId,
    };
  }
  throw new ApiError(res.status, errMsg, { kind: 'api', code, detail: detailObj, body });
}

function handleRedirectResponse(res: Response, url: URL): void {
  // Detect Cloudflare Access intercept (3xx redirect to *.cloudflareaccess.com).
  // CF Access wraps the origin and redirects unauthorized browsers to its OAuth
  // page; the API token never reaches Next.js. Fix: add a CF Access bypass
  // policy on the application for `/api/*` when `Authorization` matches ^Bearer ts_.
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location') ?? '';
    if (loc.includes('cloudflareaccess.com')) {
      throw new ApiError(res.status,
        `Cloudflare Access intercepted the request to ${url.pathname} (token never reached the API). ` +
        `In CF Zero Trust dashboard, add an Application for ${url.host}/api/* with a Bypass + Everyone policy. ` +
        `withAuthOrToken validates Bearer tokens server-side; the CF Access cookie (browser) is verified via JWKS in cf-access.ts.`,
        { kind: 'intercept' },
      );
    }
    throw new ApiError(res.status,
      `Request to ${url.pathname} was redirected to ${loc || '(no location)'} - endpoint drift or a proxy intercepted the request. Check --api url.`,
      { kind: 'intercept' },
    );
  }
}

export async function apiCall<T = unknown>(path: string, opts: Opts): Promise<T> {
  assertSafeTokenTarget(opts.token, opts.api);
  const url = new URL(path, opts.api);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cliVersion = process.env.CLI_VERSION ?? 'dev';
  const headers: Record<string, string> = {
    'accept': 'application/json',
    'user-agent': `arcops/${cliVersion}`,
    // CLI->server version handshake (item 5). Sent on every request so the
    // server can log/correlate; reading a server-sent version header requires
    // a server-side change that is out of bounds for this slice.
    'x-arcops-cli-version': cliVersion,
  };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;

  // Body shaping: FormData -> let fetch set its own multipart boundary;
  // anything else with a value -> JSON. Undefined body = no body, no header.
  const isMultipart = typeof FormData !== 'undefined' && opts.body instanceof FormData;
  let body: string | FormData | undefined;
  if (opts.body !== undefined) {
    if (isMultipart) {
      body = opts.body as FormData;
    } else {
      body = JSON.stringify(opts.body);
      headers['content-type'] = 'application/json';
    }
  }

  let res: Response;
  const method = opts.method ?? 'GET';
  const mayRetry = method === 'GET' || opts.retryable === true;
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      res = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      break;
    } catch (e) {
      const err = e as Error;
      if (err.name === 'TimeoutError') {
        throw new ApiError(0, `Request to ${url.host} timed out after ${timeoutMs}ms (override with ARCOPS_TIMEOUT_MS).`, { kind: 'timeout' });
      }
      const code = causeCode(err);
      const suffix = code ? ` (${code})` : '';
      if (!mayRetry || !isRetryableFetchThrow(err) || attempt >= RETRY_MAX_ATTEMPTS) {
        // Retries exhausted (or not allowed): name the attempt count and the
        // last underlying error so a network blip is distinguishable from a
        // service failure. Single-attempt non-retryable failures keep the
        // historical message shape (no "after 1 attempt" noise).
        const attemptsNote = attempt > 1 ? ` after ${attempt} attempts` : '';
        throw new ApiError(0, `Request to ${url.host} failed${attemptsNote}: ${err.message}${suffix}`, { kind: 'network' });
      }
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5));
    }
  }

  handleRedirectResponse(res, url);

  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    const err = e as Error;
    const code = causeCode(err);
    const suffix = code ? ` (${code})` : '';
    throw new ApiError(
      0,
      `Response from ${url.host} was interrupted: ${err.message}${suffix}`,
      { kind: 'network' },
    );
  }
  const declaredLength = res.headers.get('content-length');
  if (declaredLength && !res.headers.get('content-encoding')) {
    const expectedBytes = Number(declaredLength);
    const actualBytes = new TextEncoder().encode(text).byteLength;
    if (Number.isFinite(expectedBytes) && expectedBytes !== actualBytes) {
      throw new ApiError(
        0,
        `Response from ${url.host} was interrupted: expected ${expectedBytes} bytes, received ${actualBytes}.`,
        { kind: 'network' },
      );
    }
  }
  const ctype = res.headers.get('content-type') ?? '';

  if (!res.ok) {
    await throwApiErrorFromResponse(res, text, ctype);
  }

  if (!text) return undefined as T;
  if (!ctype.includes('application/json')) {
    // Success-path non-JSON: the endpoint drifted, the server is a different
    // version, or a proxy returned HTML. Frame as version-mismatch/intercept
    // so agents never see a bare `undefined` from destructuring HTML.
    throw new ApiError(res.status,
      `Version mismatch or request intercepted: expected JSON from ${url.pathname} but got ${ctype || 'no content-type'} (${text.length} bytes). ` +
      `The endpoint may have drifted, the server may be a different version, or a proxy returned a non-JSON page. Check --api url.`,
      { kind: 'intercept' },
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new ApiError(res.status,
      `Invalid JSON from ${url.pathname}: ${(e as Error).message}`,
      { kind: 'parse' },
    );
  }
}

export async function apiGetBytes(
  path: string,
  opts: {
    api: string;
    token: string;
    query?: Record<string, string | number | undefined>;
    accept?: string;
    timeoutMs?: number;
  },
): Promise<{ bytes: Uint8Array; contentType: string }> {
  assertSafeTokenTarget(opts.token, opts.api);
  const url = new URL(path, opts.api);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cliVersion = process.env.CLI_VERSION ?? 'dev';
  const headers: Record<string, string> = {
    'accept': opts.accept ?? 'application/octet-stream',
    'user-agent': `arcops/${cliVersion}`,
    'x-arcops-cli-version': cliVersion,
  };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;

  let res: Response;
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      break;
    } catch (e) {
      const err = e as Error;
      if (err.name === 'TimeoutError') {
        throw new ApiError(0, `Request to ${url.host} timed out after ${timeoutMs}ms (override with ARCOPS_TIMEOUT_MS).`, { kind: 'timeout' });
      }
      const code = causeCode(err);
      const suffix = code ? ` (${code})` : '';
      if (!isRetryableFetchThrow(err) || attempt >= RETRY_MAX_ATTEMPTS) {
        const attemptsNote = attempt > 1 ? ` after ${attempt} attempts` : '';
        throw new ApiError(0, `Request to ${url.host} failed${attemptsNote}: ${err.message}${suffix}`, { kind: 'network' });
      }
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1) * (0.5 + Math.random() * 0.5));
    }
  }

  handleRedirectResponse(res, url);

  const ctype = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    await throwApiErrorFromResponse(res, text, ctype);
  }

  let ab: ArrayBuffer;
  try {
    ab = await res.arrayBuffer();
  } catch (e) {
    const err = e as Error;
    const code = causeCode(err);
    const suffix = code ? ` (${code})` : '';
    throw new ApiError(
      0,
      `Response from ${url.host} was interrupted: ${err.message}${suffix}`,
      { kind: 'network' },
    );
  }
  const bytes = new Uint8Array(ab);
  const declaredLength = res.headers.get('content-length');
  if (declaredLength && !res.headers.get('content-encoding')) {
    const expectedBytes = Number(declaredLength);
    if (Number.isFinite(expectedBytes) && expectedBytes !== bytes.byteLength) {
      throw new ApiError(
        0,
        `Response from ${url.host} was interrupted: expected ${expectedBytes} bytes, received ${bytes.byteLength}.`,
        { kind: 'network' },
      );
    }
  }
  return { bytes, contentType: ctype };
}

export const apiGet    = <T = unknown>(path: string, o: Omit<Opts, 'method'>) => apiCall<T>(path, { ...o, method: 'GET' });
export const apiPost   = <T = unknown>(path: string, o: Omit<Opts, 'method'>) => apiCall<T>(path, { ...o, method: 'POST' });
export const apiPut    = <T = unknown>(path: string, o: Omit<Opts, 'method'>) => apiCall<T>(path, { ...o, method: 'PUT' });
export const apiPatch  = <T = unknown>(path: string, o: Omit<Opts, 'method'>) => apiCall<T>(path, { ...o, method: 'PATCH' });
export const apiDelete = <T = unknown>(path: string, o: Omit<Opts, 'method'>) => apiCall<T>(path, { ...o, method: 'DELETE' });

// 204 No Content / 200 with empty body still come back as undefined from
// apiCall - but typed as `unknown`, callers had to assert. This shim fixes
// that for callers that just need success/failure, not the response body.
export async function apiVoid(path: string, o: Opts): Promise<void> {
  await apiCall(path, o);
}
