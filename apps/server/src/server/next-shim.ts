// Next.js Pages Router -> TanStack Start adaptation shim.
//
// S4 (KEH-111) migrates the HTTP shell from Next.js Pages Router to TanStack
// Start 1:1, with the lib layer (src/lib/*, including withAuth / withAuthOrToken
// / cf-access / api-tokens / api-error) left byte-for-byte untouched. Those
// wrappers and handlers are written against the Next `NextApiRequest` /
// `NextApiResponse` shape: `(req, res) => ...` with `req.method / req.query /
// req.body / req.headers / req.cookies / req.user`, async-iterable `req` for
// raw bodies, and `res.status(n).json(obj) / res.end / res.setHeader /
// res.redirect / res.write / res.flushHeaders / res.headersSent / res.destroy`.
//
// TanStack Start server handlers instead receive a fetch `Request` and must
// return a `Response`. This module is the single boundary that bridges those
// two shapes so every migrated route can keep its handler verbatim and just
// call `runNextHandler(handler, request, params)`. "内部逻辑零改，只换 req/res
// 形状" (design doc §2.2).
//
// `NextReq` is a Node Readable (so `for await (chunk of req)` for raw-body
// webhooks and `formidable.parse(req)` for multipart both work unchanged) with
// the Next req properties hung off it. `NextRes` is a Node PassThrough (so
// `stream.pipe(res)` for binary downloads and `res.write` for SSE both stream
// live) with the Next res methods, and `toResponse()` yields the fetch
// `Response` (buffered for JSON, streaming for pipe/SSE).

import { Readable, PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { parse as parseCookie } from 'cookie';
import { operationalHealth } from '@/server/operational-health';

operationalHealth.register({ name: 'http-handler', kind: 'request_boundary' });

export type NextHandler = (req: any, res: any) => any;

export interface RunHandlerOptions {
  // Cap the buffered request body. Next's default bodyParser limit is ~1MB;
  // routes that set `bodyParser: false` (webhooks, multipart uploads) enforce
  // their own limits in-handler and pass a larger cap here.
  maxBodyBytes?: number;
  // When true, do not buffer request.arrayBuffer() before calling the handler;
  // instead enforce Content-Length <= maxBodyBytes upfront and stream request.body
  // lazily through NextReq after auth/tenant checks run.
  streamBody?: boolean;
}

// Next's default body-parser limit. Routes whose handlers read `req.body`
// (JSON) inherit this; a body over the cap returns 413 the same way Next would.
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

type HeaderValue = string | string[];
type HeadersBag = Record<string, HeaderValue>;

function requestIdFor(request: Request): string {
  const supplied = request.headers.get('x-request-id');
  if (supplied && REQUEST_ID_PATTERN.test(supplied)) return supplied;
  return `req_${randomUUID().replaceAll('-', '')}`;
}

function boundaryErrorResponse(
  status: number,
  requestId: string,
  code: string,
  message: string,
): Response {
  return Response.json(
    { error: { code, message }, request_id: requestId },
    { status, headers: { 'x-request-id': requestId } },
  );
}

function headersToWebHeaders(bag: HeadersBag): Headers {
  const h = new Headers();
  for (const [key, value] of Object.entries(bag)) {
    if (Array.isArray(value)) {
      for (const v of value) h.append(key, v);
    } else if (value !== undefined) {
      h.set(key, value);
    }
  }
  return h;
}

// --- Next-compatible request -------------------------------------------------

interface BuildReqArgs {
  request: Request;
  params: Record<string, string | undefined>;
  rawBody: Buffer;
  bodyStream?: ReadableStream<Uint8Array> | null;
  maxBodyBytes: number;
}

class NextReq extends Readable {
  method: string;
  url: string;
  signal: AbortSignal;
  headers: HeadersBag;
  query: Record<string, any>;
  body: any;
  cookies: Record<string, string>;
  params: Record<string, any>;
  user: any;
  socket: { remoteAddress: string };

  private pushed = false;

  constructor(args: BuildReqArgs) {
    super();
    this.method = args.request.method.toUpperCase();
    this.url = args.request.url;
    this.signal = args.request.signal;
    this.headers = collectHeaders(args.request);
    if (
      args.rawBody.length > 0 &&
      this.headers['content-length'] === undefined &&
      this.headers['transfer-encoding'] === undefined
    ) {
      this.headers['content-length'] = String(args.rawBody.length);
    }
    this.params = { ...args.params };
    this.query = collectQuery(args.request, args.params);
    this.cookies = this.headers.cookie
      ? (parseCookie(String(this.headers.cookie)) as Record<string, string>)
      : {};
    this.body = parseBody(args.rawBody, this.headers);
    this.user = undefined;
    this.socket = { remoteAddress: clientIpFromHeaders(this.headers) };
    this._rawBody = args.rawBody;
    this._bodyStream = args.bodyStream ?? null;
    this._maxBodyBytes = args.maxBodyBytes;
  }

  private _rawBody: Buffer;
  private _bodyStream: ReadableStream<Uint8Array> | null;
  private _bodyReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private _maxBodyBytes: number;
  private _pulling = false;
  private _streamEnded = false;
  private _streamedBytes = 0;

  // formidable and `for await (chunk of req)` pull from the Readable. Yield the
  // buffered raw body once, or lazily pump request.body respecting backpressure.
  _read() {
    if (this._bodyStream) {
      if (this._pulling || this._streamEnded) return;
      if (!this._bodyReader) {
        this._bodyReader = this._bodyStream.getReader();
      }
      this._pulling = true;
      const reader = this._bodyReader;
      const pullNext = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              this._streamEnded = true;
              this._pulling = false;
              this.push(null);
              return;
            }
            if (value && value.byteLength > 0) {
              this._streamedBytes += value.byteLength;
              if (this._streamedBytes > this._maxBodyBytes) {
                this._streamEnded = true;
                this._pulling = false;
                await reader.cancel().catch(() => undefined);
                this.destroy(Object.assign(new Error('413'), { status: 413 }));
                return;
              }
              const wantMore = this.push(Buffer.from(value));
              if (!wantMore) {
                this._pulling = false;
                return;
              }
            }
          }
        } catch (err) {
          this._streamEnded = true;
          this._pulling = false;
          this.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      };
      void pullNext();
      return;
    }
    if (this.pushed) return;
    this.pushed = true;
    if (this._rawBody.length > 0) this.push(this._rawBody);
    this.push(null);
  }

  _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    this._streamEnded = true;
    if (this._bodyReader) {
      void this._bodyReader.cancel().catch(() => undefined);
      this._bodyReader = null;
    }
    callback(error);
  }
}

function collectHeaders(request: Request): HeadersBag {
  const bag: HeadersBag = {};
  request.headers.forEach((value, key) => {
    // set-cookie is the one header Headers collapses distinct values for; keep
    // it as an array so anything that reads multiple cookies sees them all.
    if (key === 'set-cookie') {
      const existing = bag[key];
      bag[key] = existing ? [...(Array.isArray(existing) ? existing : [existing]), value] : [value];
    } else if (bag[key] !== undefined) {
      bag[key] = `${bag[key]}, ${value}`;
    } else {
      bag[key] = value;
    }
  });
  return bag;
}

function collectQuery(
  request: Request,
  params: Record<string, string | undefined>,
): Record<string, any> {
  // Next merges dynamic route params INTO req.query alongside search params, so
  // a handler reads `req.query.id` for `/api/sites/[id]`. Route params are the
  // router-verified identity and MUST win over an attacker-controlled same-name
  // search parameter; otherwise auth can check req.params.id while a legacy
  // handler reads a different req.query.id.
  const query: Record<string, any> = {};
  const url = new URL(request.url);
  for (const [key, value] of url.searchParams) {
    if (query[key] === undefined) {
      query[key] = value;
    } else if (Array.isArray(query[key])) {
      query[key].push(value);
    } else {
      query[key] = [query[key], value];
    }
  }
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query[key] = value;
  }
  return query;
}

function parseBody(raw: Buffer, headers: HeadersBag): any {
  if (raw.length === 0) return undefined;
  const ct = String(headers['content-type'] || '').toLowerCase();
  if (ct.includes('application/json')) {
    try {
      return JSON.parse(raw.toString('utf8'));
    } catch {
      // Malformed JSON: Next hands the handler the raw string. Preserve that.
      return raw.toString('utf8');
    }
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const out: Record<string, any> = {};
    const sp = new URLSearchParams(raw.toString('utf8'));
    for (const [k, v] of sp) out[k] = v;
    return out;
  }
  // Non-JSON (raw MIME, octet-stream, text): Next leaves req.body as the raw
  // string for text-like content and undefined otherwise. Handlers that need
  // the raw bytes read `for await (chunk of req)` rather than req.body, so the
  // exact value here only matters for the few text bodies - a string matches.
  if (ct.startsWith('text/')) return raw.toString('utf8');
  return undefined;
}

function clientIpFromHeaders(headers: HeadersBag): string {
  const xff = headers['x-forwarded-for'];
  const first = Array.isArray(xff) ? xff[0] : xff;
  if (first) return first.split(',')[0].trim();
  return '127.0.0.1';
}

// --- Next-compatible response ------------------------------------------------

class NextRes extends PassThrough {
  statusCode = 200;
  headers: HeadersBag = {};
  headersSent = false;
  ended = false;
  // True once the first body byte is written or the response ends. Streaming
  // handlers (binary `stream.pipe(res)`) set up the pipe and return BEFORE any
  // byte flows, so runNextHandler must not freeze the status/headers until the
  // first byte (or an in-handler error response) commits them - otherwise a
  // pre-first-byte stream error's `res.status(500).json(...)` would be written
  // into an already-frozen 200 response.
  committed = false;
  private responseCreated = false;
  private bufferedChunks: Buffer[] = [];

  private markCommitted() {
    if (!this.committed) {
      this.committed = true;
      this.headersSent = true;
      this.emit('commit');
    }
  }

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string | number | boolean | string[]): this {
    this.headers[name.toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value);
    return this;
  }

  getHeader(name: string): HeaderValue | undefined {
    return this.headers[name.toLowerCase()];
  }

  removeHeader(name: string): void {
    delete this.headers[name.toLowerCase()];
  }

  writeHead(
    statusOrHeaders: number | Record<string, any>,
    maybeHeaders?: Record<string, any>,
  ): void {
    if (typeof statusOrHeaders === 'number') {
      this.statusCode = statusOrHeaders;
      if (maybeHeaders)
        for (const [k, v] of Object.entries(maybeHeaders)) this.setHeader(k, v as any);
    } else {
      for (const [k, v] of Object.entries(statusOrHeaders)) this.setHeader(k, v as any);
    }
    this.headersSent = true;
  }

  json(body: any): void {
    if (!this.headers['content-type']) {
      this.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    const payload = JSON.stringify(body);
    this.write(payload);
    this.end();
  }

  send(body?: any): void {
    if (body == null) {
      this.end();
      return;
    }
    if (Buffer.isBuffer(body)) {
      this.write(body);
    } else if (typeof body === 'string') {
      if (!this.headers['content-type']) this.setHeader('Content-Type', 'text/html; charset=utf-8');
      this.write(body);
    } else {
      this.json(body);
      return;
    }
    this.end();
  }

  end(chunk?: any, ...rest: any[]): any {
    if (!this.ended) {
      this.ended = true;
      if (chunk != null) this.write(chunk);
    }
    this.markCommitted();
    return super.end();
  }

  write(chunk: any, ...rest: any[]): boolean {
    this.markCommitted();
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    if (!this.responseCreated) this.bufferedChunks.push(buffer);
    return super.write(buffer);
  }

  redirect(status: number | string, url?: string): void {
    // Next: res.redirect(url) -> 302; res.redirect(status, url).
    let code = 302;
    let target: string;
    if (url === undefined) {
      target = String(status);
    } else {
      code = typeof status === 'number' ? status : 302;
      target = url;
    }
    this.statusCode = code;
    this.setHeader('Location', target);
    this.end();
  }

  flushHeaders(): void {
    this.headersSent = true;
  }

  destroy(error?: any): this {
    this.ended = true;
    this.markCommitted();
    return super.destroy(error);
  }

  toResponse(): Response {
    const init: ResponseInit = {
      status: this.statusCode,
      headers: headersToWebHeaders(this.headers),
    };
    // JSON/send/end handlers have already completed before this boundary runs.
    // Returning their captured bytes directly avoids asking Bun to wrap an
    // already-ended Node stream, which can be marked disturbed by the runtime
    // and fail with `ReadableStream has already been used`.
    if (this.ended) {
      this.responseCreated = true;
      const body = this.bufferedChunks.length > 0 ? Buffer.concat(this.bufferedChunks) : null;
      this.bufferedChunks = [];
      return new Response(body, init);
    }
    this.responseCreated = true;
    this.bufferedChunks = [];
    // Readable.toWeb yields a Node stream/web ReadableStream; the runtime
    // (Bun/nitro) accepts it as a Response body. Cast bridges the Node vs DOM
    // ReadableStream type split so tsc is happy without changing runtime.
    const body = Readable.toWeb(this) as unknown as BodyInit;
    return new Response(body, init);
  }
}

// --- Entry point -------------------------------------------------------------

async function readRawBody(request: Request, maxBodyBytes: number): Promise<Buffer> {
  // GET/HEAD typically have no body; skip the read entirely so we never block on
  // a streaming body that isn't coming.
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return Buffer.alloc(0);
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength && contentLength > maxBodyBytes) {
    throw Object.assign(new Error('413'), { status: 413 });
  }
  const buf = Buffer.from(await request.arrayBuffer());
  if (buf.length > maxBodyBytes) {
    throw Object.assign(new Error('413'), { status: 413 });
  }
  return buf;
}

// Run a Next-style `(req, res) => ...` handler (already wrapped in its auth
// wrapper) against a fetch `Request`, returning a fetch `Response`.
export async function runNextHandler(
  handler: NextHandler,
  request: Request,
  params: Record<string, string | undefined> = {},
  options: RunHandlerOptions = {},
): Promise<Response> {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const requestId = requestIdFor(request);

  let rawBody: Buffer = Buffer.alloc(0);
  let bodyStream: ReadableStream<Uint8Array> | null = null;
  if (options.streamBody) {
    const method = request.method.toUpperCase();
    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength && contentLength > maxBodyBytes) {
      return boundaryErrorResponse(
        413,
        requestId,
        'payload_too_large',
        'The request payload is too large.',
      );
    }
    if (method !== 'GET' && method !== 'HEAD' && request.body) {
      bodyStream = request.body;
    }
  } else {
    try {
      rawBody = await readRawBody(request, maxBodyBytes);
    } catch (err: any) {
      if (err?.status === 413) {
        return boundaryErrorResponse(
          413,
          requestId,
          'payload_too_large',
          'The request payload is too large.',
        );
      }
      throw err;
    }
  }

  const req = new NextReq({ request, params, rawBody, bodyStream, maxBodyBytes });
  const res = new NextRes();
  req.headers['x-request-id'] = requestId;
  res.setHeader('x-request-id', requestId);

  // Wire client-disconnect (Nitro aborts request.signal when the client goes
  // away) to the Next 'close'/'end' events SSE handlers and cleanup hooks
  // listen for. Also tear down the response body so the stream doesn't leak.
  const signal = (request as any).signal as AbortSignal | undefined;
  let cleanedUp = false;
  const onAbort = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    req.emit('close');
    req.emit('end');
    if (!res.ended) {
      try {
        res.destroy();
      } catch {
        /* already gone */
      }
    }
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    await handler(req, res);
    // A completed handler proves the request boundary recovered. The registry
    // preserves lastFailureAt/lastFailureCode while clearing the active
    // consecutive-failure state.
    operationalHealth.success('http-handler');
  } catch {
    // Drizzle and upstream errors can embed query parameters, credentials,
    // provider resources, or tenant identifiers. The health/status boundary
    // records the failure; logs receive only a fixed code and validated request
    // ID so support can correlate a browser error without exposing payloads.
    operationalHealth.failure('http-handler', 'handler_failed');
    console.error(`[next-shim] handler_failed request_id=${requestId}`);
    if (res.headersSent || res.ended || res.committed) {
      // Body already streaming - can't replace it; tear down.
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      return new Response(null, { status: 500, headers: { 'x-request-id': requestId } });
    }
    return boundaryErrorResponse(
      500,
      requestId,
      'internal_error',
      'Arcops could not complete this request.',
    );
  }

  // Buffered handlers (res.status(N).json/send/end) finish the body inside the
  // handler, so `ended` is true here and we return the buffered response.
  if (res.ended) return res.toResponse();

  // Streaming handlers (SSE writes then returns; binary `stream.pipe(res)`
  // returns before the first byte) leave the response open. For SSE the first
  // write already happened during the handler (committed=true) - return now.
  // For piped binary responses, wait for the first byte (or an in-handler
  // error response, or client disconnect) to commit the status/headers, so a
  // pre-first-byte error can still set 500 instead of being frozen as 200.
  if (!res.committed) {
    await new Promise<void>((resolve) => {
      res.once('commit', () => resolve());
      res.once('close', () => resolve());
    });
  }

  return res.toResponse();
}

// Helper for routes whose handler dispatches on req.method: wire every HTTP
// method TanStack exposes to the same adapted handler so unsupported methods
// fall through to the handler's own 405 (matching Next, where the handler
// receives all methods), instead of TanStack's 404.
export function allMethods(
  handler: NextHandler,
  options: RunHandlerOptions = {},
): Record<
  string,
  (ctx: { request: Request; params?: Record<string, string | undefined> }) => Promise<Response>
> {
  const fn = ({
    request,
    params,
  }: {
    request: Request;
    params?: Record<string, string | undefined>;
  }) => runNextHandler(handler, request, params ?? {}, options);
  return {
    GET: fn,
    POST: fn,
    PUT: fn,
    PATCH: fn,
    DELETE: fn,
    HEAD: fn,
    OPTIONS: fn,
  };
}
