// Inbox handlers — full lifecycle (read, snooze, assign, archive, reply, draft).
// Server contract is in `~/projects/saas/quay/src/lib/inbox.ts`. State machine:
//   open ⇄ snoozed ⇄ closed (via mark-read / snooze / archive / unarchive)
//   open → spam (via spam; unarchive reopens). block/unblock edit the
//   site sender blocklist (workspace admin only).
//   assign / unassign updates assigneeEmail (independent axis from status).

import { resolveAuth } from '../config';
import { apiCall, apiGet, apiPost, apiDelete, ApiError } from '../api';
import {
  detectOutputFormat, printJson, printTable,
  error, success, info, warn, withSpinner, runSuccess,
  type OutputFormat,
} from '../output';
import { resolveSiteOrExit } from '../lib/site-resolve';
import { openEditor } from '../lib/editor';
import { confirmByTyping } from '../lib/confirm';
import { renderTemplate, readTemplate } from '../lib/templates';
import { parseSnoozeUntil } from '../lib/snooze-parse';
import { deriveDraftSendKey, deriveReplyKey, deriveSendKey } from '../lib/idempotency-key';
import { hasMarkdown, renderMarkdownEmail } from '../lib/markdown-email';
import { splitList } from '../dispatch';
import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';

// Map common attachment extensions to MIME types. The server (formidable)
// trusts the part's Content-Type, and Cloudflare forwards it as-is, so a
// missing type lands as application/octet-stream — which makes some mail
// clients show a PDF/image as a generic blob. Dependency-free on purpose;
// covers the file kinds we actually email (invoices, receipts, exports).
const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function mimeForFile(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

// ─── Helpers ──────────────────────────────────────────────────────────

function requireThreadId(args: { 'thread-id'?: string }): number {
  const id = Number(args['thread-id']);
  if (!Number.isFinite(id)) { error('thread-id required'); process.exit(2); }
  return id;
}

// GET /api/sites/:id/inbox/messages/:messageId/body (KEH-277).
// text_source/truncated arrived with KEH-277 - pre-upgrade servers omit
// them, so both are optional here and surface as null, never guessed.
type InboxMessageBody = {
  text: string | null;
  html: string | null;
  attachments?: Record<string, unknown>[];
  text_source?: 'body' | 'snippet_fallback';
  truncated?: boolean;
};

type DeliveryAcceptance = {
  uid: string;
  status: 'queued' | 'sending' | 'sent' | 'failed' | 'unknown';
  acceptedAt: string;
};

type ReplySendResult = { messageId: number; delivery?: DeliveryAcceptance };
type NewSendResult = { threadId: number; messageId: number; delivery?: DeliveryAcceptance };

function sendResultTitle(noun: 'Reply' | 'Email' | 'Draft', delivery?: DeliveryAcceptance): string {
  if (!delivery || delivery.status === 'sent') return `${noun} sent`;
  if (delivery.status === 'queued') return `${noun} queued`;
  if (delivery.status === 'sending') return `${noun} sending`;
  if (delivery.status === 'failed') return `${noun} delivery failed`;
  return `${noun} delivery status unknown`;
}

// Send-class success output (output discipline: stdout = data). JSON mode
// emits the full result object for machine parsing. Text mode emits ONE stable
// stdout success line carrying the outbound messageId (and delivery uid when
// present) so an agent can key success on stdout even without --output json -
// previously text-mode send success wrote NOTHING to stdout, which broke the
// "stdout carries the {threadId,messageId} success marker" contract and could
// drive a contract-trusting agent into a duplicate resend. The ✓ decoration
// stays on stderr.
function printSendSuccess(opts: {
  fmt: OutputFormat;
  noun: 'Reply' | 'Email' | 'Draft';
  messageId: number;
  threadId?: number;
  delivery?: DeliveryAcceptance;
  result?: unknown;
  elapsedMs: number;
  // Used when delivery is absent (e.g. a same-key network retry that
  // confirmed exactly one outbound without a delivery record): appended to the
  // text-mode stdout line and shown as the stderr completion detail.
  note?: string;
}): void {
  if (opts.fmt === 'json') {
    printJson(opts.result);
  } else {
    const where = opts.threadId !== undefined
      ? `thread #${opts.threadId} message #${opts.messageId}`
      : `message #${opts.messageId}`;
    process.stdout.write(
      `${opts.noun} sent (${where})${opts.delivery ? `, delivery ${opts.delivery.uid}` : ''}${opts.note ? ` - ${opts.note}` : ''}\n`,
    );
  }
  runSuccess({
    title: sendResultTitle(opts.noun, opts.delivery),
    elapsedMs: opts.elapsedMs,
    extra: opts.delivery ? `delivery ${opts.delivery.uid}` : opts.note,
  });
}

function requireDraftId(args: { 'draft-id'?: string }): number {
  const id = Number(args['draft-id']);
  if (!Number.isFinite(id)) { error('draft-id required'); process.exit(2); }
  return id;
}

// --attach is a repeatable flag (one file per occurrence). A comma-separated
// value like `--attach a.pdf,b.pdf` is a common mistake - the whole string
// becomes one filename and ENOENTs. Reject it explicitly with a clear message
// instead of letting it surface as a confusing read/stat error (contract item
// 1: failures must exit non-zero with an actionable cause).
function parseAttachPaths(raw: string | undefined): string[] {
  const paths = splitList(raw);
  for (const p of paths) {
    if (p.includes(',')) {
      error(`--attach takes one file per flag; repeat --attach for multiple files (comma-separated lists are not supported). Got: ${p}`);
      process.exit(2);
    }
  }
  return paths;
}

// verify-after-send (contract item 3): after a send-class action returns
// success, re-fetch the thread and confirm the accepted outbound message row
// exists. With durable delivery this proves Arcops accepted responsibility,
// not that the provider has sent it; callers must inspect `delivery` before
// choosing their success language.
// `expectedMessageId` (from send / draft.send responses) is checked first;
// otherwise a new outbound vs `preSendOutboundIds` proves the send landed.
async function verifyOutboundLanded(
  auth: { api: string; token: string },
  siteId: number,
  threadId: number,
  opts: { expectedMessageId?: number; preSendOutboundIds?: Set<number> } = {},
): Promise<void> {
  const data = await apiGet<{ messages: Array<{ id: number; direction: string }> }>(
    `/api/sites/${siteId}/inbox/threads/${threadId}`,
    { api: auth.api, token: auth.token },
  );
  const outbounds = data.messages.filter((m) => m.direction === 'outbound');
  let landed: boolean;
  if (opts.expectedMessageId !== undefined) {
    landed = outbounds.some((m) => m.id === opts.expectedMessageId);
  } else {
    const pre = opts.preSendOutboundIds ?? new Set<number>();
    landed = outbounds.some((m) => !pre.has(m.id));
  }
  if (!landed) {
    throw new Error(
      `Send returned success but no outbound message landed on thread ${threadId} - the email may not have been sent. ` +
      `Re-check with: arcops inbox show <site> ${threadId}`,
    );
  }
}

// ─── Cold-send network-failure recovery (KEH-164 round 3) ──────────────
// Rounds 1-2 probed the recent-threads list to identify the failed send's new
// thread; Gate rejected both because ANY recency-window mechanism is racy (a
// pre-existing matching thread just outside the window can be bumped in by
// unrelated activity). Round 3 abandons probing entirely: the Idempotency-Key
// header already carries a client-unique token with the send, and the server's
// reserve/replay store (arcops-server src/lib/idempotency.ts) is the
// authoritative record of it. Recovery = re-issue the IDENTICAL request with
// the SAME key:
//   - original was processed  -> the server replays the stored first result
//     (NO duplicate side effect) -> positively confirmed landed.
//   - original never arrived  -> the retry performs the send, exactly once
//     overall - which is the intended end state anyway.
//   - 409 idempotency_in_progress -> the original is still in flight (or
//     crashed after the side effect but before commit) -> bounded backoff,
//     then re-evaluate; exhausting the budget reports status unknown.
//   - network error again -> status unknown + manual check.
// No clocks, no list ordering, and no other actor's activity can tilt the
// verdict, and the ambiguity fallback never guesses success.

// Total same-key retry budget after the original network failure.
const RECOVERY_MAX_ATTEMPTS = 3;
// Cap on each 409-in_progress wait so a persistently in-flight original
// (crashed post-side-effect, pre-commit) fails fast instead of parking the
// CLI for the server's 5-minute in_progress TTL.
const RECOVERY_IN_PROGRESS_WAIT_CAP_MS = 10_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Re-issue the failed send with the same Idempotency-Key until it succeeds
// (replay or exactly-once completion), the budget runs out, or a definitive
// server verdict surfaces. Returns the send result on success; throws an
// ApiError describing the unknown status otherwise. Non-network, non-409
// errors (4xx/5xx, idempotency_conflict) are re-thrown as-is.
async function resendWithSameKey<T>(opts: {
  send: () => Promise<T>;
  networkError: ApiError; // original network/timeout ambiguity, for diagnostics
  manualCheck: string;    // e.g. `arcops inbox ls <site>`
}): Promise<T> {
  let lastNetworkError = opts.networkError;
  let sawInProgress = false;
  for (let attempt = 1; attempt <= RECOVERY_MAX_ATTEMPTS; attempt++) {
    try {
      return await opts.send();
    } catch (e) {
      if (e instanceof ApiError && e.kind === 'api' && e.code === 'idempotency_in_progress') {
        sawInProgress = true;
        const detail = e.detail as { retry_after_sec?: unknown } | undefined;
        const waitSec = typeof detail?.retry_after_sec === 'number' ? detail.retry_after_sec : 5;
        const waitMs = Math.min(waitSec * 1000, RECOVERY_IN_PROGRESS_WAIT_CAP_MS);
        info(`Original send still in flight on the server; re-checking in ${Math.round(waitMs / 1000)}s (attempt ${attempt}/${RECOVERY_MAX_ATTEMPTS})…`);
        await sleep(waitMs);
        continue;
      }
      if (e instanceof ApiError && (e.kind === 'network' || e.kind === 'timeout')) {
        lastNetworkError = e;
        continue;
      }
      throw e;
    }
  }
  // Budget exhausted: report unknown, never a guessed success (CEO r3
  // ambiguity fallback).
  throw new ApiError(0,
    `Send request failed (network): ${opts.networkError.message}. ` +
    (sawInProgress
      ? `The same-key retry kept finding the original request in flight, so its outcome cannot be confirmed. ` +
        `Send status unknown - confirm manually with: ${opts.manualCheck} before re-running (a post-crash re-run is deduped by the idempotency key only if the original never reached the side effect).`
      : `The same-key retry also failed to reach the server (${lastNetworkError.message}). ` +
        `Send status unknown - confirm manually with: ${opts.manualCheck}. Re-running the same command is safe: the idempotency key replays a completed send instead of duplicating it.`),
    { kind: 'network' },
  );
}

// Shared verdict for the three send call sites. Returns the probe hit when
// the outbound is confirmed landed (caller reports success, exit 0). Throws
// otherwise: not-landed -> failure with the safe-to-retry hint (the stable
// idempotency key replays server-side, no duplicate); probe failure -> send
// status unknown with a manual-check command. Thrown errors surface through
// dispatch's emitError (JSON envelope in pipe mode, exit 1).
// Resolve reply body from any of: --body, --body-file, --template, $EDITOR.
// Returns { body, source } so callers can label preview output.
async function resolveBody(args: {
  body?: string;
  'body-file'?: string;
  template?: string;
}, ctx: { editorSeed?: string; templateVars?: Record<string, string | undefined> }): Promise<{ body: string; source: string }> {
  if (args.body) return { body: args.body, source: 'flag' };

  if (args['body-file']) {
    const file = args['body-file'];
    const raw = file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8');
    return { body: raw, source: file === '-' ? 'stdin' : `file:${file}` };
  }

  if (args.template) {
    const raw = readTemplate(args.template);
    const rendered = renderTemplate(raw, ctx.templateVars ?? {});
    return { body: rendered, source: `template:${args.template}` };
  }

  // pipe / non-TTY must never block on an interactive editor (contract item
  // 4). Require an explicit body source when stdin is not a TTY.
  if (!process.stdin.isTTY) {
    error('No body source provided (--body, --body-file, or --template) and stdin is not a TTY; refusing to open an interactive editor.');
    process.exit(2);
  }
  const edited = openEditor('', ctx.editorSeed ?? 'Compose your reply.');
  return { body: edited, source: 'editor' };
}

function templateVarsFromThread(thread: {
  subject?: string | null;
  participant_emails?: string[];
}, siteDomain: string, lastInboundFrom?: string): Record<string, string | undefined> {
  return {
    thread_subject: thread.subject ?? '',
    customer_email: lastInboundFrom ?? thread.participant_emails?.[0] ?? '',
    site_domain: siteDomain,
  };
}

// Quote the most recent inbound message body inline. Server stores bodies
// per-message so we round-trip an extra GET. No-op if there's no inbound.
async function buildQuotedReply(
  body: string,
  auth: { api: string; token: string },
  siteId: number,
  threadId: number,
  thread: { messages?: Array<{ id: number; from_email: string; received_at: string; direction: string }> },
): Promise<string> {
  const messages = thread.messages ?? [];
  // pick most recent inbound
  const lastInbound = [...messages].reverse().find((m) => m.direction === 'inbound');
  if (!lastInbound) {
    info('--quote: no inbound message on this thread, skipping quote');
    return body;
  }
  const { text } = await apiGet<{ text: string | null; html: string | null }>(
    `/api/sites/${siteId}/inbox/messages/${lastInbound.id}/body`,
    { api: auth.api, token: auth.token },
  );
  if (!text || !text.trim()) {
    info('--quote: prior message has no plain-text body, skipping quote');
    return body;
  }
  const date = new Date(lastInbound.received_at).toUTCString();
  const quoted = text.split('\n').map((l) => '> ' + l).join('\n');
  return `${body}\n\nOn ${date}, ${lastInbound.from_email} wrote:\n${quoted}\n`;
}

// KEH-274: render the body to email-safe HTML so recipients see formatted
// markdown (tables / headings / bold / code) instead of bare `##` and
// `|---|`. The server ships bodyHtml as the text/html part of a
// multipart/alternative email alongside the required plain-text body. A body
// with no markdown constructs returns undefined -> no bodyHtml is sent and the
// email goes out text-only, byte-identical to pre-KEH-274 (acceptance #5).
function renderBodyHtml(body: string): string | undefined {
  return hasMarkdown(body) ? renderMarkdownEmail(body) : undefined;
}

// KEH-278 C: dry-run preview. Prints the would-be-delivered email - rendered
// HTML plus the plain-text body - WITHOUT sending, consuming an idempotency
// key, creating a draft, or prompting. `bodyHtml` is produced by the exact
// same `renderBodyHtml` call the real send uses, on the same final (post-quote
// for reply) body, so what you see here is byte-for-byte what the recipient
// would get (C2: one render path - never a second one that can drift). The
// branch returns before any write/idempotency/confirm code, so C3 (no writes,
// no key, no draft) holds by construction. `--output json` yields a parseable
// object on stdout (C4); text mode prints a human-readable block on stdout
// (the rendered content is the data the caller asked for, not noise).
function printDryRun(opts: {
  action: 'send' | 'reply';
  output?: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  bodyText: string;
  bodyHtml: string | undefined;
  attachPaths: string[];
}): void {
  info('Dry run: nothing sent, no idempotency key consumed, no draft created.');
  const fmt = detectOutputFormat(opts.output);
  if (fmt === 'json') {
    printJson({
      action: opts.action,
      dryRun: true,
      from: opts.from,
      to: opts.to,
      ...(opts.cc && opts.cc.length > 0 ? { cc: opts.cc } : {}),
      subject: opts.subject,
      bodyText: opts.bodyText,
      ...(opts.bodyHtml ? { bodyHtml: opts.bodyHtml } : {}),
      attach: opts.attachPaths.map((p) => basename(p)),
    });
    return;
  }
  process.stdout.write(`\n─ Dry run (${opts.action}) - nothing will be sent ──────\n`);
  process.stdout.write(`From:     ${opts.from}\n`);
  process.stdout.write(`To:       ${opts.to.join(', ')}\n`);
  if (opts.cc && opts.cc.length > 0) process.stdout.write(`Cc:       ${opts.cc.join(', ')}\n`);
  process.stdout.write(`Subject:  ${opts.subject}\n`);
  if (opts.attachPaths.length > 0) {
    process.stdout.write(`Attach:   ${opts.attachPaths.map((p) => `${basename(p)} (${statSync(p).size}B)`).join(', ')}\n`);
  }
  process.stdout.write(`\n─ Plain-text body (${opts.bodyText.length} chars) ──\n`);
  process.stdout.write(opts.bodyText + (opts.bodyText.endsWith('\n') ? '' : '\n'));
  if (opts.bodyHtml) {
    process.stdout.write(`\n─ Rendered HTML (text/html part) ────────────────────\n`);
    process.stdout.write(opts.bodyHtml + '\n');
  } else {
    process.stdout.write(`\nRendered HTML: none (body has no Markdown constructs; email sends text-only, byte-identical to a plain send).\n`);
  }
  process.stdout.write(`──────────────────────────────────────────────────────\n`);
}

// ─── Listing + reading ────────────────────────────────────────────────

export async function ls(args: {
  site?: string;
  unread?: string; status?: string; channel?: string; assignee?: string; unassigned?: string;
  from?: string; search?: string; limit?: string; cursor?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = {};
  if (args.unread === 'true') query.unread = 'true';
  if (args.status) query.status = args.status;
  if (args.channel) {
    if (!['all', 'email', 'telegram'].includes(args.channel)) {
      error(`Invalid --channel "${args.channel}" (expected all, email, or telegram).`);
      process.exit(2);
    }
    query.channel = args.channel;
  }
  if (args.unassigned === 'true') query.assignee = 'unassigned';
  else if (args.assignee) query.assignee = args.assignee;
  if (args.from) query.from = args.from;
  if (args.search) query.search = args.search;
  if (args.limit) query.limit = args.limit;
  // Cursor pagination (C4): hand back the opaque `nextCursor` from the previous
  // page to fetch the next. Treated as a black box - the server owns the format.
  if (args.cursor) query.cursor = args.cursor;

  const data = await apiGet<{
    threads: Record<string, unknown>[];
    counts: Record<string, number>;
    nextCursor?: string | null;
  }>(`/api/sites/${site.id}/inbox/threads`, { api: auth.api, token: auth.token, query });

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data);
  if (data.counts) {
    const c = data.counts;
    info(`open=${c.open ?? 0}  waiting=${c.waiting ?? 0}  snoozed=${c.snoozed ?? 0}  closed=${c.closed ?? 0}`);
  }
  const tableRows = data.threads.map((t) => ({
    ...t,
    channel: t.channel ?? 'email',
    visibility: t.visibility ?? 'private',
    tg_username: t.tg_username
      ? `@${String(t.tg_username).replace(/^@/, '')}`
      : t.contact_handle ?? '',
  }));
  printTable(
    tableRows,
    ['id', 'channel', 'visibility', 'tg_username', 'subject', 'last_message_at', 'unread_for_ops', 'assignee_email', 'status'],
  );
  // Surface the next-page cursor so an agent (or human) can page through a
  // large inbox without parsing JSON. Absent => last page.
  if (data.nextCursor) {
    info(`More results: arcops inbox ls ${site.domain} --cursor ${data.nextCursor}`);
  }
}

// Cross-site inbox search: `arcops inbox search <term>`. `inbox ls --search`
// is single-site, but "which site does this customer's mail live on?" is a
// cross-cutting question (a customer can mail any of the founder's products).
// This verb fans the same subject-search out across every readable site and
// annotates each hit with site_domain so an agent can route without a manual
// `for s in site; inbox ls $s --search ...` loop.
export async function search(args: {
  term?: string;
  status?: string; unread?: string; limit?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const term = (args.term ?? '').trim();
  if (!term) { error('search term required: arcops inbox search <term>'); process.exit(2); }

  const { sites } = await apiGet<{ sites: { id: number; domain: string }[] }>('/api/sites', auth);
  if (sites.length === 0) { error('No sites available in this org.'); process.exit(1); }

  // Per-site cap: cross-site scans are for routing, not deep paging. Clamp
  // into [1, 50] so a stray --limit can't hammer every site with one huge page.
  const perSiteLimit = Math.min(Math.max(parseInt(args.limit ?? '10', 10) || 10, 1), 50);
  const query: Record<string, string | number> = { search: term, limit: perSiteLimit };
  if (args.status) query.status = args.status;
  if (args.unread === 'true') query.unread = 'true';

  // Fan out concurrently. One failing site (e.g. no inbox for a fresh site)
  // must not sink the whole scan - the failure is surfaced as a warn and the
  // remaining sites still report.
  const perSite = await Promise.all(sites.map(async (site) => {
    try {
      const data = await apiGet<{ threads: Record<string, unknown>[] }>(
        `/api/sites/${site.id}/inbox/threads`,
        { api: auth.api, token: auth.token, query },
      );
      return data.threads.map((t) => ({ ...t, site_id: site.id, site_domain: site.domain }));
    } catch (e) {
      warn(`inbox search skipped ${site.domain}: ${(e as Error).message}`);
      return [];
    }
  }));
  const threads = perSite.flat();

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') {
    return printJson({ search: term, sites_scanned: sites.length, threads });
  }
  if (threads.length === 0) {
    info(`No threads matching "${term}" across ${sites.length} sites.`);
    return;
  }
  info(`${threads.length} thread(s) matching "${term}" across ${sites.length} sites:`);
  printTable(threads, ['site_domain', 'id', 'subject', 'last_message_at', 'status', 'unread_for_ops']);
}

export async function show(args: {
  site?: string; 'thread-id'?: string; full?: string; 'with-context'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);

  const data = await apiGet<{
    thread: Record<string, unknown>;
    messages: Record<string, unknown>[];
    drafts?: Record<string, unknown>[];
  }>(`/api/sites/${site.id}/inbox/threads/${threadId}`, { api: auth.api, token: auth.token });

  type ThreadContextResponse = {
    channel?: string;
    visibility?: string;
    tg_verified?: boolean | null;
    tg_user_id?: number | null;
    tg_username?: string | null;
    customer_matched?: boolean;
    product_user_id?: number | null;
    counterparty_email?: string | null;
    stripe?: {
      matched?: boolean;
      lifetime_gross_cents?: number;
      lifetime_refund_cents?: number;
      lifetime_net_cents?: number;
      refund_count?: number;
      subscription?: {
        status?: string | null;
        mrr_cents?: number | null;
        plan_interval?: string | null;
      } | null;
    };
    attribution?: {
      first?: { source?: string | null; referrer?: string | null; landing?: string | null };
      last?: { source?: string | null; referrer?: string | null; landing?: string | null };
    } | null;
    other_threads?: Array<{ id: number; channel?: string; site_domain?: string; status?: string }>;
  };

  let contextData: ThreadContextResponse | null = null;
  if (args['with-context'] === 'true') {
    contextData = await apiGet<ThreadContextResponse>(
      `/api/sites/${site.id}/inbox/threads/${threadId}/context`,
      { api: auth.api, token: auth.token },
    );
  }

  // --full (KEH-277): fan out to the message body endpoint and merge the
  // complete body into each message. Default stays snippet-only so
  // list-style usage doesn't pay for full bodies. Any body-fetch failure
  // aborts the command non-zero (via apiGet throwing) - a partial thread
  // presented as complete would be the silent-truncation bug this flag
  // exists to kill.
  if (args.full === 'true') {
    for (const m of data.messages) {
      const body = await apiGet<InboxMessageBody>(
        `/api/sites/${site.id}/inbox/messages/${m.id}/body`,
        { api: auth.api, token: auth.token },
      );
      m.body_text = body.text;
      m.body_html = body.html;
      m.attachments = body.attachments ?? [];
      // text_source/truncated were added to the endpoint with KEH-277; an
      // older server omits them. null = "unknown" - never guessed.
      m.body_text_source = body.text_source ?? null;
      m.body_truncated = body.truncated ?? null;
    }
  }

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') {
    return printJson(contextData ? { ...data, context: contextData } : data);
  }
  const channel = String(contextData?.channel ?? data.thread.channel ?? 'email');
  const visibility = String(contextData?.visibility ?? data.thread.visibility ?? 'private');
  const tgUsername = data.thread.tg_username
    ? `@${String(data.thread.tg_username).replace(/^@/, '')}`
    : null;
  const takeover = data.thread.human_takeover_until
    ? String(data.thread.human_takeover_until)
    : null;
  process.stderr.write(`Thread: ${data.thread.subject}\n`);
  process.stderr.write(
    `Status: ${data.thread.status}  Unread: ${data.thread.unread_for_ops}  Assignee: ${data.thread.assignee_email ?? '—'}\n`,
  );
  process.stderr.write(
    `Channel: ${channel} (${visibility})${tgUsername ? `  TG: ${tgUsername}` : ''}${takeover ? `  Human takeover until: ${takeover}` : ''}\n`,
  );
  if (contextData) {
    if (channel === 'telegram' && contextData.tg_verified === false) {
      process.stderr.write(
        'Context: TG unverified (customer billing & history hidden)\n',
      );
    } else if (contextData.customer_matched || contextData.stripe?.matched) {
      const who =
        contextData.counterparty_email ??
        (contextData.product_user_id != null ? `user #${contextData.product_user_id}` : 'matched');
      const net = ((contextData.stripe?.lifetime_net_cents ?? 0) / 100).toFixed(2);
      const gross = ((contextData.stripe?.lifetime_gross_cents ?? 0) / 100).toFixed(2);
      const refund = ((contextData.stripe?.lifetime_refund_cents ?? 0) / 100).toFixed(2);
      const sub = contextData.stripe?.subscription;
      const subSummary = sub
        ? `  sub=${sub.status ?? 'unknown'}${sub.mrr_cents != null ? ` ($${(sub.mrr_cents / 100).toFixed(2)}/mo)` : ''}`
        : '';
      process.stderr.write(
        `Context: ${contextData.tg_verified ? 'TG verified · ' : ''}${who} · LTV $${net} (gross $${gross}, refunded $${refund})${subSummary}\n`,
      );
      if (contextData.attribution) {
        const firstSrc =
          contextData.attribution.first?.source ?? contextData.attribution.first?.referrer ?? '—';
        const lastSrc =
          contextData.attribution.last?.source ?? contextData.attribution.last?.referrer ?? '—';
        process.stderr.write(
          `Attribution: first=${firstSrc} (${contextData.attribution.first?.landing ?? '—'})  last=${lastSrc} (${contextData.attribution.last?.landing ?? '—'})\n`,
        );
      }
      if (Array.isArray(contextData.other_threads) && contextData.other_threads.length > 0) {
        process.stderr.write(
          `Prior threads: ${contextData.other_threads.map((t) => `${t.channel === 'telegram' ? 'TG' : 'Mail'} #${t.id} (${t.site_domain ?? ''})`).join(', ')}\n`,
        );
      }
    } else {
      process.stderr.write('Context: No matching customer billing profile\n');
    }
  }
  if (Array.isArray(data.drafts) && data.drafts.length > 0) {
    for (const d of data.drafts) {
      const flags = Array.isArray(d.safety_flags)
        ? d.safety_flags.filter((f): f is string => typeof f === 'string')
        : [];
      process.stderr.write(
        `Draft #${d.id}: status=${d.approval_status ?? 'draft'}` +
          (d.source ? `  source=${d.source}` : '') +
          (flags.length > 0 ? `  safety_flags=${flags.join(',')}` : '') +
          '\n',
      );
    }
  }
  if (args.full !== 'true') {
    const tableMessages = data.messages.map((m) => ({
      ...m,
      sender: m.from_email ?? m.sender_handle ?? '—',
    }));
    printTable(tableMessages, ['id', 'sender', 'subject', 'direction', 'received_at']);
    return;
  }
  // --full text mode: the bodies ARE the data -> stdout. Truncation and
  // html-only cases render as explicit bracketed markers, never as silence.
  for (const m of data.messages) {
    const sender = (m.from_email as string | null) ?? (m.sender_handle as string | null) ?? 'unknown';
    info(`── message #${m.id} · ${m.direction} · from ${sender} · ${m.received_at}`);
    const channelMeta = m.channel_meta as {
      quoted_context?: {
        messageId?: number;
        senderId?: number | null;
        senderUsername?: string | null;
        senderName?: string | null;
        text?: string | null;
      } | null;
    } | null | undefined;
    const quoted = channelMeta?.quoted_context;
    if (quoted) {
      const qWho = quoted.senderUsername
        ? `@${String(quoted.senderUsername).replace(/^@/, '')}`
        : quoted.senderName || (quoted.senderId ? `tg:${quoted.senderId}` : `#${quoted.messageId ?? '?'}`);
      process.stdout.write(`[Replying to ${qWho}${quoted.text ? `: ${quoted.text}` : ''}]\n`);
    }
    const text = m.body_text as string | null;
    if (m.body_truncated === true) {
      process.stdout.write(`${text ?? ''}\n[TRUNCATED: server holds only the ≤500-char snippet for this message (legacy row, body never backfilled)]\n\n`);
    } else if (text != null) {
      process.stdout.write(`${text}\n\n`);
    } else if (typeof m.body_html === 'string') {
      process.stdout.write(`[HTML-only body — ${m.body_html.length} bytes — re-run with --output json to read body_html]\n\n`);
    } else {
      process.stdout.write('[no body stored for this message]\n\n');
    }
    for (const a of (m.attachments ?? []) as Record<string, unknown>[]) {
      process.stdout.write(`[attachment: ${a.filename ?? '(unnamed)'} (${a.content_type ?? 'unknown type'}${typeof a.size === 'number' ? `, ${a.size} bytes` : ''})]\n`);
    }
  }
}

// ─── State mutations ──────────────────────────────────────────────────

export async function read(args: {
  site?: string; 'thread-id'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);
  await apiPost(`/api/sites/${site.id}/inbox/threads/${threadId}/mark-read`, {
    api: auth.api, token: auth.token,
    // KEH-270: mark-read is idempotent (re-marking a read thread is a no-op),
    // so it joins the transient-network retry whitelist explicitly.
    retryable: true,
  });
  success(`Thread ${threadId} marked read.`);
}

export async function snooze(args: {
  site?: string; 'thread-id'?: string; until?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);
  if (!args.until) { error('--until is required (e.g. 3d, tomorrow, 2026-05-01T09:00Z)'); process.exit(2); }
  const untilIso = parseSnoozeUntil(args.until);
  await apiPost(`/api/sites/${site.id}/inbox/threads/${threadId}/snooze`, {
    api: auth.api, token: auth.token,
    body: { until: untilIso },
  });
  success(`Thread ${threadId} snoozed until ${untilIso}.`);
}

export async function assign(args: {
  site?: string; 'thread-id'?: string; to?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);
  if (!args.to || !args.to.includes('@')) { error('--to <email> is required'); process.exit(2); }
  await apiPost(`/api/sites/${site.id}/inbox/threads/${threadId}/assign`, {
    api: auth.api, token: auth.token,
    body: { email: args.to },
  });
  success(`Thread ${threadId} assigned to ${args.to}.`);
}

export async function unassign(args: {
  site?: string; 'thread-id'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);
  await apiPost(`/api/sites/${site.id}/inbox/threads/${threadId}/assign`, {
    api: auth.api, token: auth.token,
    body: { email: null },
  });
  success(`Thread ${threadId} unassigned.`);
}

export async function archive(args: {
  site?: string; 'thread-id'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);
  await apiPost(`/api/sites/${site.id}/inbox/threads/${threadId}/close`, {
    api: auth.api, token: auth.token,
  });
  success(`Thread ${threadId} archived.`);
}

export async function unarchive(args: {
  site?: string; 'thread-id'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);
  await apiPost(`/api/sites/${site.id}/inbox/threads/${threadId}/open`, {
    api: auth.api, token: auth.token,
  });
  success(`Thread ${threadId} reopened.`);
}

export async function spam(args: {
  site?: string; 'thread-id'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);
  await apiPost(`/api/sites/${site.id}/inbox/threads/${threadId}/spam`, {
    api: auth.api, token: auth.token,
  });
  success(`Thread ${threadId} marked as spam. Reopen with: arcops inbox unarchive ${site.domain} ${threadId}`);
}

// ─── Sender blocklist (workspace admin) ──────────────────────────────

type BlocklistResult = { blocklist: string[]; markedSpamCount: number };

function requirePattern(args: { pattern?: string }): string {
  const pattern = (args.pattern ?? '').trim();
  if (!pattern) {
    error('pattern required: a sender email (a@b.com) or @domain (put --keep-existing after the pattern)');
    process.exit(2);
  }
  return pattern;
}

// The blocklist write needs an identified human owner/admin on the server
// (requireCurrentOrgAdminActor): org-scoped API keys, the usual worker
// credential, always get 403 workspace_admin_required. Restate it as an
// actionable message while keeping the server code for JSON consumers.
async function postBlocklist(
  verb: 'block' | 'unblock',
  siteId: number,
  body: Record<string, unknown>,
  auth: { api: string; token: string },
): Promise<BlocklistResult> {
  try {
    return await apiPost<BlocklistResult>(`/api/sites/${siteId}/inbox/blocklist`, {
      api: auth.api, token: auth.token, body,
    });
  } catch (e) {
    if (e instanceof ApiError && e.code === 'workspace_admin_required') {
      throw new ApiError(
        e.status,
        `inbox ${verb} needs an identified workspace owner/admin (server: workspace_admin_required). ` +
          'Org-scoped API keys are always refused here; use the Arcops inbox UI as an owner/admin, ' +
          'or a legacy ts_ token mapped to one. To mark a single thread, use ' +
          '`arcops inbox spam <site> <thread-id>` instead.',
        { kind: e.kind, code: e.code, detail: e.detail, body: e.body },
      );
    }
    throw e;
  }
}

export async function block(args: {
  site?: string; pattern?: string; 'keep-existing'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const pattern = requirePattern(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  // Any presence of the flag keeps existing threads (the conservative side):
  // the generic parser can hand a bool flag a value (`--keep-existing=TRUE`).
  const markExistingSpam = args['keep-existing'] === undefined;
  const result = await postBlocklist('block', site.id, { action: 'block', pattern, markExistingSpam }, auth);
  if (detectOutputFormat(args.output) === 'json') return printJson(result);
  success(
    `Blocked ${pattern} on ${site.domain}` +
      (markExistingSpam ? `; ${result.markedSpamCount} existing thread(s) marked spam.` : '; existing threads left as they are.'),
  );
}

export async function unblock(args: {
  site?: string; pattern?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const pattern = requirePattern(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const result = await postBlocklist('unblock', site.id, { action: 'unblock', pattern }, auth);
  if (detectOutputFormat(args.output) === 'json') return printJson(result);
  success(`Unblocked ${pattern} on ${site.domain}. Threads already marked spam stay spam (reopen with inbox unarchive).`);
}

export async function blocklist(args: {
  site?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const data = await apiGet<{ blocklist: string[] }>(`/api/sites/${site.id}/inbox/blocklist`, auth);
  if (detectOutputFormat(args.output) === 'json') return printJson({ blocklist: data.blocklist });
  if (data.blocklist.length === 0) {
    info(`No blocked senders on ${site.domain}.`);
    return;
  }
  printTable(data.blocklist.map((pattern) => ({ pattern })), ['pattern']);
}

// ─── Reply (with templates / attachments / quote) ─────────────────────

type ThreadShowResult = {
  thread: {
    channel?: string;
    visibility?: string;
    tg_username?: string | null;
    subject: string | null;
    participant_emails: string[];
    status: string;
    assignee_email: string | null;
  };
  messages: Array<{
    id: number;
    from_email: string | null;
    sender_handle?: string | null;
    received_at: string;
    direction: string;
  }>;
};

export async function reply(args: {
  site?: string; 'thread-id'?: string;
  body?: string; 'body-file'?: string; template?: string;
  attach?: string; quote?: string; 'reply-all'?: string; yes?: string;
  'dry-run'?: string;
  'idempotency-key'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const threadId = requireThreadId(args);

  const data = await apiGet<ThreadShowResult>(
    `/api/sites/${site.id}/inbox/threads/${threadId}`,
    { api: auth.api, token: auth.token },
  );

  const isTelegram = data.thread.channel === 'telegram';
  const lastInboundMsg = [...data.messages].reverse().find((m) => m.direction === 'inbound');
  const lastInboundFrom = lastInboundMsg?.from_email ?? undefined;
  const lastInboundHandle =
    lastInboundMsg?.sender_handle ??
    (data.thread.tg_username ? `@${data.thread.tg_username.replace(/^@/, '')}` : undefined);
  const vars = templateVarsFromThread(data.thread, site.domain, lastInboundFrom ?? lastInboundHandle);

  let { body, source } = await resolveBody(args, {
    editorSeed: `Reply to thread #${threadId} (${data.thread.subject}) on ${site.domain}.`,
    templateVars: vars,
  });

  if (args.quote === 'true') {
    body = await buildQuotedReply(
      body,
      auth,
      site.id,
      threadId,
      {
        messages: data.messages.map((m) => ({
          id: m.id,
          from_email: m.from_email ?? m.sender_handle ?? 'sender',
          received_at: m.received_at,
          direction: m.direction,
        })),
      },
    );
  }

  // KEH-274: HTML part rendered from the final (post-quote) markdown body.
  const bodyHtml = isTelegram ? undefined : renderBodyHtml(body);

  const attachPaths = parseAttachPaths(args.attach);
  const subject = data.thread.subject || 'Re: (no subject)';

  const replyAll = !isTelegram && args['reply-all'] === 'true';
  const ownDomain = `@${site.domain}`;
  const fromAddress = `support@${site.domain}`;
  const toList = isTelegram
    ? [lastInboundHandle || 'telegram']
    : (
      lastInboundFrom
      && lastInboundFrom.toLowerCase() !== fromAddress.toLowerCase()
      && !lastInboundFrom.toLowerCase().endsWith(ownDomain)
    )
      ? [lastInboundFrom]
      : data.thread.participant_emails.filter((e) => e && !e.toLowerCase().endsWith(ownDomain));
  const ccList = replyAll
    ? data.thread.participant_emails.filter((e) => {
      const n = (e ?? '').toLowerCase();
      return n && !n.endsWith(ownDomain) && !toList.some((t) => t.toLowerCase() === n);
    })
    : [];
  const toRecipients = toList.join(', ');
  const ccRecipients = ccList.join(', ');
  const recipients = isTelegram
    ? `${toRecipients} (${data.thread.visibility === 'public_group' ? 'TG · Public Group' : 'TG · DM'})`
    : ccRecipients
      ? `${toRecipients} (cc: ${ccRecipients})`
      : toRecipients;

  // KEH-278 C: dry-run renders the would-be reply and stops - no send, no
  // idempotency key, no draft, no confirm. bodyHtml above is the same render
  // the real send would ship.
  if (args['dry-run'] === 'true') {
    printDryRun({
      action: 'reply',
      output: args.output,
      from: `support@${site.domain}`,
      to: toList,
      cc: ccList,
      subject,
      bodyText: body,
      bodyHtml,
      attachPaths,
    });
    return;
  }

  process.stderr.write(`\n─ Reply preview ─────────────────────────────────────\n`);
  process.stderr.write(`Site:     ${site.domain}\n`);
  process.stderr.write(`To:       ${recipients}\n`);
  process.stderr.write(`Mode:     ${replyAll ? 'reply-all (cc other participants)' : 'reply to sender only'}\n`);
  process.stderr.write(`Subject:  ${subject}\n`);
  process.stderr.write(`Source:   ${source}\n`);
  if (attachPaths.length > 0) {
    process.stderr.write(`Attach:   ${attachPaths.map((p) => `${basename(p)} (${statSync(p).size}B)`).join(', ')}\n`);
  }
  process.stderr.write(`Body:     [${body.length} chars]\n`);
  process.stderr.write(body.split('\n').map((l) => '          ' + l).join('\n') + '\n');
  process.stderr.write(`─────────────────────────────────────────────────────\n`);

  if (args.yes !== 'true') {
    const ok = await confirmByTyping(site.domain, `Type the site domain (${site.domain}) to confirm send: `);
    if (!ok) { error('Send aborted.'); process.exit(1); }
  }

  // C1/KEH-116: stable Idempotency-Key so a retry replays the first result on
  // the server instead of sending a second reply. --idempotency-key overrides.
  const idempotencyKey = args['idempotency-key'] ?? deriveReplyKey(site.id, threadId, body, attachPaths, replyAll);

  const start = Date.now();
  // Capture the server-returned messageId so verify-after-send confirms THAT
  // message exists on the thread. This works for both a fresh send (new
  // messageId) AND an idempotent replay (server returns the original messageId
  // without creating a new outbound). The old pre-send-snapshot approach
  // falsely reported failure on replay because no NEW outbound appeared.
  const doReply = (): Promise<ReplySendResult> => {
    if (attachPaths.length === 0) {
      return apiPost<ReplySendResult>(
        `/api/sites/${site.id}/inbox/threads/${threadId}/reply`,
        { api: auth.api, token: auth.token, idempotencyKey, body: { body, replyAll, ...(bodyHtml ? { bodyHtml } : {}) } },
      );
    }
    const fd = new FormData();
    fd.append('body', body);
    fd.append('replyAll', String(replyAll));
    if (bodyHtml) fd.append('bodyHtml', bodyHtml);
    for (const p of attachPaths) {
      const buf = readFileSync(p);
      fd.append('attachments', new Blob([buf], { type: mimeForFile(p) }), basename(p));
    }
    return apiCall<ReplySendResult>(
      `/api/sites/${site.id}/inbox/threads/${threadId}/reply`,
      { api: auth.api, token: auth.token, idempotencyKey, method: 'POST', body: fd },
    );
  };
  let result: ReplySendResult;
  try {
    result = await withSpinner(`Sending reply to ${recipients}…`, doReply);
  } catch (e) {
    if (!(e instanceof ApiError && (e.kind === 'network' || e.kind === 'timeout'))) throw e;
    warn(`Send response was not confirmed (${e.kind}): ${e.message}`);
    info('Retrying with the same Idempotency-Key to recover the authoritative acceptance result…');
    result = await resendWithSameKey({
      send: doReply,
      networkError: e,
      manualCheck: `arcops inbox show ${site.domain} ${threadId}`,
    });
  }
  await verifyOutboundLanded(auth, site.id, threadId, { expectedMessageId: result.messageId });
  printSendSuccess({
    fmt: detectOutputFormat(args.output),
    noun: 'Reply',
    messageId: result.messageId,
    delivery: result.delivery,
    result,
    elapsedMs: Date.now() - start,
  });
}

// ─── Outbound new thread (cold send / customer-initiated chat fallback) ──

// Parse `--to a@x.com,b@y.com` into a trimmed, deduped, lowercased list.
// Comma-separated keeps the flag count down vs `--to a --to b` and matches
// how operators paste recipients from other tools.
function parseEmailList(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const e = part.trim().toLowerCase();
    if (!e) continue;
    if (seen.has(e)) continue;
    seen.add(e);
    out.push(e);
  }
  return out;
}

export async function send(args: {
  site?: string;
  to?: string; cc?: string;
  subject?: string;
  from?: string;
  body?: string; 'body-file'?: string; template?: string;
  attach?: string;
  yes?: string;
  'dry-run'?: string;
  'idempotency-key'?: string;
  token?: string; api?: string; output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);

  const toList = parseEmailList(args.to);
  if (toList.length === 0) { error('--to <email>[,email...] is required'); process.exit(2); }
  const ccList = parseEmailList(args.cc);
  for (const e of [...toList, ...ccList]) {
    if (!e.includes('@')) { error(`Invalid email: ${e}`); process.exit(2); }
  }

  const subject = (args.subject ?? '').trim();
  if (!subject) { error('--subject <text> is required'); process.exit(2); }

  const fromLocal = (args.from ?? 'support').trim();

  const { body, source } = await resolveBody(args, {
    editorSeed: `New email to ${toList.join(', ')} on ${site.domain}\nSubject: ${subject}`,
    templateVars: {
      site_domain: site.domain,
      customer_email: toList[0],
    },
  });
  if (!body || !body.trim()) { error('Body is empty.'); process.exit(2); }

  // KEH-274: HTML part rendered from the markdown body.
  const bodyHtml = renderBodyHtml(body);

  const attachPaths = parseAttachPaths(args.attach);

  // KEH-278 C: dry-run renders the would-be email and stops - no send, no
  // idempotency key, no draft, no confirm. bodyHtml above is the same render
  // the real send would ship, so the preview cannot drift from delivery.
  if (args['dry-run'] === 'true') {
    printDryRun({
      action: 'send',
      output: args.output,
      from: `${fromLocal}@${site.domain}`,
      to: toList,
      cc: ccList,
      subject,
      bodyText: body,
      bodyHtml,
      attachPaths,
    });
    return;
  }

  process.stderr.write(`\n─ Send preview ──────────────────────────────────────\n`);
  process.stderr.write(`Site:     ${site.domain}\n`);
  process.stderr.write(`From:     ${fromLocal}@${site.domain}\n`);
  process.stderr.write(`To:       ${toList.join(', ')}\n`);
  if (ccList.length > 0) process.stderr.write(`Cc:       ${ccList.join(', ')}\n`);
  process.stderr.write(`Subject:  ${subject}\n`);
  process.stderr.write(`Source:   ${source}\n`);
  if (attachPaths.length > 0) {
    process.stderr.write(`Attach:   ${attachPaths.map((p) => `${basename(p)} (${statSync(p).size}B)`).join(', ')}\n`);
  }
  process.stderr.write(`Body:     [${body.length} chars]\n`);
  process.stderr.write(body.split('\n').map((l) => '          ' + l).join('\n') + '\n');
  process.stderr.write(`─────────────────────────────────────────────────────\n`);

  if (args.yes !== 'true') {
    const ok = await confirmByTyping(site.domain, `Type the site domain (${site.domain}) to confirm send: `);
    if (!ok) { error('Send aborted.'); process.exit(1); }
  }

  // C1/KEH-116: stable Idempotency-Key so a retry replays the first result on
  // the server instead of sending a second email. --idempotency-key overrides.
  const idempotencyKey = args['idempotency-key']
    ?? deriveSendKey(site.id, { to: toList, cc: ccList, subject, body, fromLocal }, attachPaths);

  const start = Date.now();
  // The send request is a named function so the network-error recovery can
  // re-issue the IDENTICAL request (same Idempotency-Key) - see the catch.
  const doSend = (): Promise<NewSendResult> => {
    if (attachPaths.length === 0) {
      return apiPost<NewSendResult>(
        `/api/sites/${site.id}/inbox/send`,
        {
          api: auth.api, token: auth.token, idempotencyKey,
          body: {
            to: toList,
            ...(ccList.length > 0 ? { cc: ccList } : {}),
            subject,
            body,
            ...(bodyHtml ? { bodyHtml } : {}),
            from: fromLocal,
          },
        },
      );
    }
    // Multipart: comma-joined email lists match the server's splitEmails parse.
    const fd = new FormData();
    fd.append('to', toList.join(','));
    if (ccList.length > 0) fd.append('cc', ccList.join(','));
    fd.append('subject', subject);
    fd.append('body', body);
    if (bodyHtml) fd.append('bodyHtml', bodyHtml);
    fd.append('from', fromLocal);
    for (const p of attachPaths) {
      fd.append('attachments', new Blob([readFileSync(p)], { type: mimeForFile(p) }), basename(p));
    }
    return apiPost<NewSendResult>(
      `/api/sites/${site.id}/inbox/send`,
      { api: auth.api, token: auth.token, idempotencyKey, body: fd },
    );
  };
  let result: NewSendResult;
  try {
    result = await withSpinner(`Sending new email to ${toList.join(', ')}…`, doSend);
  } catch (e) {
    // KEH-164 r3: a lost response (network) is not proof of failure. Re-issue
    // the identical request with the same Idempotency-Key: a processed
    // original replays its stored result (no duplicate), an unprocessed one
    // is completed by this retry - exactly once either way. No probing, no
    // recency windows, race-free by the server's (site_id, key) uniqueness.
    if (!(e instanceof ApiError && (e.kind === 'network' || e.kind === 'timeout'))) throw e;
    warn(`Send response was not confirmed (${e.kind}): ${e.message}`);
    info('Retrying with the same Idempotency-Key: a processed send replays its stored result (no duplicate); an unreceived one is completed by this retry, exactly once…');
    result = await resendWithSameKey({
      send: doSend,
      networkError: e,
      manualCheck: `arcops inbox ls ${site.domain}`,
    });
    // Same contract-item-3 guarantee as the normal path: the reported
    // messageId must exist on the thread before claiming success.
    await verifyOutboundLanded(auth, site.id, result.threadId, { expectedMessageId: result.messageId });
    printSendSuccess({
      fmt: detectOutputFormat(args.output),
      noun: 'Email',
      messageId: result.messageId,
      threadId: result.threadId,
      delivery: result.delivery,
      result,
      elapsedMs: Date.now() - start,
      note: result.delivery
        ? undefined
        : `same-key retry confirms exactly one outbound on thread #${result.threadId} as message #${result.messageId}`,
    });
    return;
  }

  // verify-after-send (contract item 3): confirm the outbound message the
  // server reported actually landed on the thread before claiming success.
  await verifyOutboundLanded(auth, site.id, result.threadId, { expectedMessageId: result.messageId });

  printSendSuccess({
    fmt: detectOutputFormat(args.output),
    noun: 'Email',
    messageId: result.messageId,
    threadId: result.threadId,
    delivery: result.delivery,
    result,
    elapsedMs: Date.now() - start,
  });
}

// ─── Durable outbound delivery state ──────────────────────────────────

export const delivery = {
  async show(args: {
    site?: string; 'delivery-id'?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const deliveryId = args['delivery-id']?.trim();
    if (!deliveryId) { error('delivery-id required'); process.exit(2); }
    const result = await apiGet<{ delivery: Record<string, unknown> }>(
      `/api/sites/${site.id}/inbox/deliveries/${encodeURIComponent(deliveryId)}`,
      { api: auth.api, token: auth.token },
    );
    if (detectOutputFormat(args.output) === 'json') return printJson(result);
    printTable([result.delivery], [
      'delivery_uid', 'status', 'provider', 'attempt_count', 'message_id', 'updated_at',
    ]);
  },

  async retry(args: {
    site?: string; 'delivery-id'?: string; 'confirm-duplicate-risk'?: string; yes?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const deliveryId = args['delivery-id']?.trim();
    if (!deliveryId) { error('delivery-id required'); process.exit(2); }
    const confirmDuplicateRisk = args['confirm-duplicate-risk'] === 'true';
    if (args.yes !== 'true') {
      const prompt = confirmDuplicateRisk
        ? `Provider acceptance is uncertain. Retrying may send a duplicate email. Type the site domain (${site.domain}) to accept this risk: `
        : `Type the site domain (${site.domain}) to confirm retry: `;
      const ok = await confirmByTyping(site.domain, prompt);
      if (!ok) { error('Retry aborted.'); process.exit(1); }
    }
    const result = await apiPost<{ delivery: Record<string, unknown> }>(
      `/api/sites/${site.id}/inbox/deliveries/${encodeURIComponent(deliveryId)}/retry`,
      { api: auth.api, token: auth.token, body: { confirmDuplicateRisk } },
    );
    if (detectOutputFormat(args.output) === 'json') return printJson(result);
    runSuccess({
      title: 'Delivery queued',
      extra: `${deliveryId} • ${site.domain}`,
    });
  },
};

// ─── Draft sub-namespace ──────────────────────────────────────────────

export const draft = {
  async create(args: {
    site?: string; 'thread-id'?: string;
    body?: string; 'body-file'?: string; template?: string; quote?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const threadId = requireThreadId(args);

    const data = await apiGet<ThreadShowResult>(
      `/api/sites/${site.id}/inbox/threads/${threadId}`,
      { api: auth.api, token: auth.token },
    );
    const lastInboundMsg = [...data.messages].reverse().find((m) => m.direction === 'inbound');
    const lastInboundFrom =
      lastInboundMsg?.from_email ??
      lastInboundMsg?.sender_handle ??
      (data.thread.tg_username ? `@${data.thread.tg_username.replace(/^@/, '')}` : undefined);
    const vars = templateVarsFromThread(data.thread, site.domain, lastInboundFrom);

    let { body, source } = await resolveBody(args, {
      editorSeed: `Draft reply to thread #${threadId} on ${site.domain}\nLines starting with # are stripped.`,
      templateVars: vars,
    });
    if (args.quote === 'true') {
      body = await buildQuotedReply(
        body,
        auth,
        site.id,
        threadId,
        {
          messages: data.messages.map((m) => ({
            id: m.id,
            from_email: m.from_email ?? m.sender_handle ?? 'sender',
            received_at: m.received_at,
            direction: m.direction,
          })),
        },
      );
    }

    // KEH-276: HTML part rendered from the final (post-quote) markdown body,
    // same as reply/send (KEH-274). The server stores it on the draft and
    // draft send ships it as the text/html part; no markdown -> undefined ->
    // text-only draft, byte-identical to pre-KEH-276.
    const bodyHtml = data.thread.channel === 'telegram' ? undefined : renderBodyHtml(body);

    const result = await apiPost<{ draft: { id: number; approval_status?: string; safety_flags?: string[] } }>(
      `/api/sites/${site.id}/inbox/threads/${threadId}/drafts`,
      { api: auth.api, token: auth.token, body: { body_text: body, ...(bodyHtml ? { bodyHtml } : {}), source: 'cli' } },
    );
    const fmt = detectOutputFormat(args.output);
    if (fmt === 'json') return printJson(result);
    const flags = result.draft.safety_flags ?? [];
    if (flags.length > 0) {
      warn(`Draft #${result.draft.id} carries safety_flags: ${flags.join(', ')}`);
    }
    success(`Draft #${result.draft.id} saved (${source}). Send with: arcops inbox draft send ${site.domain} ${threadId} ${result.draft.id}`);
  },

  async ls(args: {
    site?: string; 'thread-id'?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const threadId = requireThreadId(args);
    const data = await apiGet<{ drafts: Array<Record<string, unknown>> }>(
      `/api/sites/${site.id}/inbox/threads/${threadId}/drafts`,
      { api: auth.api, token: auth.token },
    );
    const fmt = detectOutputFormat(args.output);
    if (fmt === 'json') return printJson(data.drafts);
    if (data.drafts.length === 0) {
      info(`No pending drafts on thread ${threadId}.`);
      return;
    }
    const tableRows = data.drafts.map((d) => ({
      ...d,
      approval_status: d.approval_status ?? d.approvalStatus ?? 'draft',
      source: d.source ?? 'human',
      safety_flags: Array.isArray(d.safety_flags)
        ? d.safety_flags.join(', ')
        : Array.isArray(d.safetyFlagsJson)
          ? (d.safetyFlagsJson as unknown[]).join(', ')
          : '',
    }));
    printTable(tableRows, ['id', 'approval_status', 'source', 'safety_flags', 'createdAt']);
  },

  async show(args: {
    site?: string; 'thread-id'?: string; 'draft-id'?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const threadId = requireThreadId(args);
    const draftId = requireDraftId(args);
    const data = await apiGet<{
      draft: {
        id: number;
        bodyText: string;
        createdAt: string;
        approval_status?: string;
        source?: string;
        safety_flags?: string[];
      };
    }>(
      `/api/sites/${site.id}/inbox/threads/${threadId}/drafts/${draftId}`,
      { api: auth.api, token: auth.token },
    );
    const fmt = detectOutputFormat(args.output);
    if (fmt === 'json') return printJson(data.draft);
    const approval = data.draft.approval_status ?? 'draft';
    const src = data.draft.source ?? 'human';
    const flags = data.draft.safety_flags ?? [];
    process.stderr.write(
      `Draft #${data.draft.id}  •  status ${approval}  •  source ${src}  •  created ${data.draft.createdAt}\n`,
    );
    if (flags.length > 0) {
      warn(`safety_flags: ${flags.join(', ')}`);
    }
    process.stdout.write(data.draft.bodyText);
    if (!data.draft.bodyText.endsWith('\n')) process.stdout.write('\n');
  },

  async approve(args: {
    site?: string; 'thread-id'?: string; 'draft-id'?: string;
    body?: string; 'body-file'?: string; 'no-send'?: string; yes?: string;
    'idempotency-key'?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const threadId = requireThreadId(args);
    const draftId = requireDraftId(args);
    const sendNow = args['no-send'] !== 'true';

    let customBody: string | undefined;
    if (args.body || args['body-file']) {
      const resolved = await resolveBody(args, {
        editorSeed: `Approve draft #${draftId} on thread #${threadId}`,
      });
      customBody = resolved.body;
    }

    if (sendNow && args.yes !== 'true') {
      const { draft } = await apiGet<{
        draft: { id: number; bodyText: string; createdAt: string; safety_flags?: string[] };
      }>(
        `/api/sites/${site.id}/inbox/threads/${threadId}/drafts/${draftId}`,
        { api: auth.api, token: auth.token },
      );
      const previewBody = customBody ?? draft.bodyText;
      process.stderr.write(`\n─ Draft approve & send preview ──────────────────────\n`);
      process.stderr.write(`Site:     ${site.domain}\n`);
      process.stderr.write(`Draft:    #${draft.id} (${draft.createdAt})\n`);
      if ((draft.safety_flags?.length ?? 0) > 0) {
        warn(`safety_flags: ${draft.safety_flags!.join(', ')}`);
      }
      process.stderr.write(`Body:     [${previewBody.length} chars]\n`);
      process.stderr.write(previewBody.split('\n').map((l) => '          ' + l).join('\n') + '\n');
      process.stderr.write(`─────────────────────────────────────────────────────\n`);

      const ok = await confirmByTyping(site.domain, `Type the site domain (${site.domain}) to approve and send: `);
      if (!ok) { error('Approval aborted.'); process.exit(1); }
    }

    const idempotencyKey = sendNow
      ? (args['idempotency-key'] ?? deriveDraftSendKey(site.id, draftId))
      : undefined;

    const start = Date.now();
    const doApprove = () =>
      apiPost<{ ok: boolean; messageId?: number; delivery?: DeliveryAcceptance; draft?: Record<string, unknown> }>(
        `/api/sites/${site.id}/inbox/threads/${threadId}/drafts/${draftId}/approve`,
        {
          api: auth.api,
          token: auth.token,
          idempotencyKey,
          body: {
            ...(customBody !== undefined ? { body_text: customBody } : {}),
            send: sendNow,
          },
        },
      );

    let result: { ok: boolean; messageId?: number; delivery?: DeliveryAcceptance; draft?: Record<string, unknown> };
    if (!sendNow) {
      result = await doApprove();
      if (detectOutputFormat(args.output) === 'json') return printJson(result);
      success(`Draft #${draftId} approved (not sent).`);
      return;
    }

    try {
      result = await withSpinner(`Approving & sending draft #${draftId}…`, doApprove);
    } catch (e) {
      if (!(e instanceof ApiError && (e.kind === 'network' || e.kind === 'timeout'))) throw e;
      warn(`Approve/send response was not confirmed (${e.kind}): ${e.message}`);
      info('Retrying with the same Idempotency-Key to recover the authoritative acceptance result…');
      result = await resendWithSameKey({
        send: doApprove,
        networkError: e,
        manualCheck: `arcops inbox show ${site.domain} ${threadId}`,
      });
    }
    if (result.messageId !== undefined) {
      await verifyOutboundLanded(auth, site.id, threadId, { expectedMessageId: result.messageId });
      printSendSuccess({
        fmt: detectOutputFormat(args.output),
        noun: 'Draft',
        messageId: result.messageId,
        delivery: result.delivery,
        result,
        elapsedMs: Date.now() - start,
      });
      return;
    }
    if (detectOutputFormat(args.output) === 'json') return printJson(result);
    success(`Draft #${draftId} approved.`);
  },

  async reject(args: {
    site?: string; 'thread-id'?: string; 'draft-id'?: string; reason?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const threadId = requireThreadId(args);
    const draftId = requireDraftId(args);
    const result = await apiPost<{ ok: boolean; draft: Record<string, unknown> }>(
      `/api/sites/${site.id}/inbox/threads/${threadId}/drafts/${draftId}/reject`,
      {
        api: auth.api,
        token: auth.token,
        body: {
          ...(args.reason ? { reason: args.reason } : {}),
        },
      },
    );
    if (detectOutputFormat(args.output) === 'json') return printJson(result);
    success(`Draft #${draftId} rejected.`);
  },

  async send(args: {
    site?: string; 'thread-id'?: string; 'draft-id'?: string; yes?: string;
    'idempotency-key'?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const threadId = requireThreadId(args);
    const draftId = requireDraftId(args);

    // The preview GET is interactive UX only. On the --yes (agent) path skip
    // it entirely: the drafts read route filters out sent drafts, so a RETRY
    // of an already-sent draft would 404 at the preview and never reach the
    // send endpoint's idempotency replay (second production-e2e bug). The send
    // endpoint is the sole authority on draft state.
    if (args.yes !== 'true') {
      const { draft } = await apiGet<{ draft: { id: number; bodyText: string; createdAt: string } }>(
        `/api/sites/${site.id}/inbox/threads/${threadId}/drafts/${draftId}`,
        { api: auth.api, token: auth.token },
      );

      process.stderr.write(`\n─ Draft preview ─────────────────────────────────────\n`);
      process.stderr.write(`Site:     ${site.domain}\n`);
      process.stderr.write(`Draft:    #${draft.id} (${draft.createdAt})\n`);
      process.stderr.write(`Body:     [${draft.bodyText.length} chars]\n`);
      process.stderr.write(draft.bodyText.split('\n').map((l) => '          ' + l).join('\n') + '\n');
      process.stderr.write(`─────────────────────────────────────────────────────\n`);

      const ok = await confirmByTyping(site.domain, `Type the site domain (${site.domain}) to confirm send: `);
      if (!ok) { error('Send aborted.'); process.exit(1); }
    }

    // C1/KEH-116: draftId is the natural stable key - a retry of the same
    // draft send reuses it, so the server replays the first result instead of
    // sending a second outbound. --idempotency-key overrides.
    const idempotencyKey = args['idempotency-key'] ?? deriveDraftSendKey(site.id, draftId);

    const start = Date.now();
    const doDraftSend = () => apiPost<ReplySendResult>(
      `/api/sites/${site.id}/inbox/threads/${threadId}/drafts/${draftId}/send`,
      { api: auth.api, token: auth.token, idempotencyKey },
    );
    let result: ReplySendResult;
    try {
      result = await withSpinner(`Sending draft #${draftId}…`, doDraftSend);
    } catch (e) {
      if (!(e instanceof ApiError && (e.kind === 'network' || e.kind === 'timeout'))) throw e;
      warn(`Send response was not confirmed (${e.kind}): ${e.message}`);
      info('Retrying with the same Idempotency-Key to recover the authoritative acceptance result…');
      result = await resendWithSameKey({
        send: doDraftSend,
        networkError: e,
        manualCheck: `arcops inbox show ${site.domain} ${threadId}`,
      });
    }
    // verify-after-send (contract item 3): confirm the promoted draft landed
    // as an outbound message on the thread.
    await verifyOutboundLanded(auth, site.id, threadId, { expectedMessageId: result.messageId });
    printSendSuccess({
      fmt: detectOutputFormat(args.output),
      noun: 'Draft',
      messageId: result.messageId,
      delivery: result.delivery,
      result,
      elapsedMs: Date.now() - start,
    });
  },

  async rm(args: {
    site?: string; 'thread-id'?: string; 'draft-id'?: string;
    token?: string; api?: string; output?: string;
  }) {
    const auth = resolveAuth(args);
    const site = await resolveSiteOrExit(args.site ?? '', auth);
    const threadId = requireThreadId(args);
    const draftId = requireDraftId(args);
    await apiDelete(
      `/api/sites/${site.id}/inbox/threads/${threadId}/drafts/${draftId}`,
      { api: auth.api, token: auth.token },
    );
    success(`Draft #${draftId} discarded.`);
  },
};
