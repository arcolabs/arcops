import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  body: unknown;
}

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let tmpHome: string;
let requests: RecordedRequest[] = [];
let nextMessageId = 900;
let approveShouldBlock = false;
let messagesState: Array<Record<string, unknown>> = [];

function resetMockState() {
  requests = [];
  nextMessageId = 900;
  approveShouldBlock = false;
  messagesState = [
    {
      id: 101,
      direction: 'inbound',
      from_email: null,
      sender_handle: 'alice_tg',
      subject: 'Telegram group question',
      snippet: 'Can I renew early?',
      received_at: '2026-12-08T10:00:00Z',
      channel_meta: {
        quoted_context: {
          messageId: 88,
          senderId: 555,
          senderUsername: 'bob_mod',
          senderName: 'Bob',
          text: 'Check billing settings',
        },
      },
    },
  ];
}

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, MAIN, ...args, '--api', baseUrl, '--token', 'test-token'],
    {
      env: {
        ...process.env,
        HOME: tmpHome,
        NO_COLOR: '1',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'arcops-cli-tg-test-'));
  resetMockState();

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let body: unknown = null;
      if (req.method === 'POST' || req.method === 'PATCH') {
        const text = await req.text();
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = text;
        }
      }
      requests.push({
        method: req.method,
        pathname: url.pathname,
        search: url.search,
        body,
      });

      if (url.pathname === '/api/sites' && req.method === 'GET') {
        return Response.json({
          sites: [{ id: 1, domain: 'example.com' }],
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads' && req.method === 'GET') {
        return Response.json({
          counts: { open: 1, waiting: 0, snoozed: 0, closed: 0 },
          threads: [
            {
              id: 55,
              channel: 'telegram',
              visibility: 'public_group',
              tg_username: 'alice_tg',
              subject: 'Telegram group question',
              last_message_at: '2026-12-08T10:00:00Z',
              unread_for_ops: 1,
              assignee_email: null,
              status: 'open',
            },
          ],
          nextCursor: null,
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55' && req.method === 'GET') {
        return Response.json({
          thread: {
            id: 55,
            channel: 'telegram',
            visibility: 'public_group',
            tg_username: 'alice_tg',
            human_takeover_until: '2026-12-08T12:00:00Z',
            subject: 'Telegram group question',
            status: 'open',
            unread_for_ops: 1,
            assignee_email: null,
            participant_emails: [],
          },
          messages: messagesState,
          drafts: [
            {
              id: 12,
              approval_status: 'pending_approval',
              source: 'ai',
              safety_flags: ['public_group_ai_draft', 'mentions_refund'],
              createdAt: '2026-12-08T10:05:00Z',
            },
          ],
        });
      }

      if (url.pathname === '/api/sites/1/inbox/messages/101/body' && req.method === 'GET') {
        return Response.json({
          text: 'Can I renew early?',
          html: null,
          attachments: [],
          text_source: 'body',
          truncated: false,
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55/drafts' && req.method === 'GET') {
        return Response.json({
          drafts: [
            {
              id: 12,
              approval_status: 'pending_approval',
              source: 'ai',
              safety_flags: ['public_group_ai_draft', 'mentions_refund'],
              createdAt: '2026-12-08T10:05:00Z',
            },
          ],
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55/drafts/12' && req.method === 'GET') {
        return Response.json({
          draft: {
            id: 12,
            bodyText: 'You can renew any time from Billing.',
            createdAt: '2026-12-08T10:05:00Z',
            approval_status: 'pending_approval',
            source: 'ai',
            safety_flags: ['public_group_ai_draft'],
          },
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55/drafts/12/approve' && req.method === 'POST') {
        if (approveShouldBlock) {
          return Response.json(
            {
              error: {
                code: 'outbound_safety_blocked',
                message: 'Blocked by outbound safety gate',
                detail: {
                  safety_flags: ['public_group_ai_draft', 'forbidden_term'],
                },
              },
            },
            { status: 422 },
          );
        }
        const payload = (body ?? {}) as { send?: boolean };
        if (payload.send === false) {
          return Response.json({
            ok: true,
            draft: { id: 12, approval_status: 'approved' },
          });
        }
        const messageId = nextMessageId++;
        messagesState.push({
          id: messageId,
          direction: 'outbound',
          from_email: null,
          sender_handle: 'support_bot',
          subject: 'Re: Telegram group question',
          received_at: '2026-12-08T10:06:00Z',
        });
        return Response.json({
          ok: true,
          messageId,
          delivery: { uid: `tg-${messageId}`, status: 'sent', acceptedAt: '2026-12-08T10:06:00Z' },
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55/drafts/12/reject' && req.method === 'POST') {
        return Response.json({
          ok: true,
          draft: { id: 12, approval_status: 'rejected' },
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55/reply' && req.method === 'POST') {
        const messageId = nextMessageId++;
        messagesState.push({
          id: messageId,
          direction: 'outbound',
          from_email: null,
          sender_handle: 'support_bot',
          subject: 'Re: Telegram group question',
          received_at: '2026-12-08T10:07:00Z',
        });
        return Response.json({
          messageId,
          delivery: { uid: `tg-${messageId}`, status: 'sent', acceptedAt: '2026-12-08T10:07:00Z' },
        });
      }

      return Response.json({ error: { message: `Unhandled route: ${req.method} ${url.pathname}` } }, { status: 404 });
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  resetMockState();
});

describe('inbox telegram & draft approval CLI', () => {
  test('inbox ls --channel telegram passes query and prints channel/visibility/tg_username', async () => {
    const res = await runCli(['inbox', 'ls', 'example.com', '--channel', 'telegram', '--output', 'text']);
    expect(res.code).toBe(0);
    const listReq = requests.find((r) => r.pathname === '/api/sites/1/inbox/threads');
    expect(listReq?.search).toContain('channel=telegram');
    expect(res.stdout).toContain('telegram');
    expect(res.stdout).toContain('public_group');
    expect(res.stdout).toContain('@alice_tg');

    const jsonRes = await runCli(['inbox', 'ls', 'example.com', '--channel', 'telegram', '--output', 'json']);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { threads: Array<{ channel: string; visibility: string }> };
    expect(parsed.threads[0]?.channel).toBe('telegram');
    expect(parsed.threads[0]?.visibility).toBe('public_group');
  });

  test('inbox ls rejects invalid --channel non-zero', async () => {
    const res = await runCli(['inbox', 'ls', 'example.com', '--channel', 'discord']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('Invalid --channel');
  });

  test('inbox show and --full surface Telegram metadata, quoted_context, and draft safety flags', async () => {
    const summaryRes = await runCli(['inbox', 'show', 'example.com', '55', '--output', 'text']);
    expect(summaryRes.code).toBe(0);
    expect(summaryRes.stderr).toContain('Channel: telegram (public_group)  TG: @alice_tg  Human takeover until: 2026-12-08T12:00:00Z');
    expect(summaryRes.stderr).toContain('Draft #12: status=pending_approval  source=ai  safety_flags=public_group_ai_draft,mentions_refund');
    expect(summaryRes.stdout).toContain('alice_tg');

    const fullRes = await runCli(['inbox', 'show', 'example.com', '55', '--full', '--output', 'text']);
    expect(fullRes.code).toBe(0);
    expect(fullRes.stdout).toContain('[Replying to @bob_mod: Check billing settings]');
    expect(fullRes.stdout).toContain('Can I renew early?');
  });

  test('inbox draft ls and show surface approval_status, source, and safety_flags', async () => {
    const lsRes = await runCli(['inbox', 'draft', 'ls', 'example.com', '55', '--output', 'text']);
    expect(lsRes.code).toBe(0);
    expect(lsRes.stdout).toContain('pending_approval');
    expect(lsRes.stdout).toContain('public_group_ai_draft, mentions_refund');

    const showRes = await runCli(['inbox', 'draft', 'show', 'example.com', '55', '12', '--output', 'text']);
    expect(showRes.code).toBe(0);
    expect(showRes.stderr).toContain('status pending_approval  •  source ai');
    expect(showRes.stderr).toContain('safety_flags: public_group_ai_draft');
    expect(showRes.stdout).toContain('You can renew any time from Billing.');
  });

  test('inbox draft approve handles --no-send, default send, and 422 outbound_safety_blocked', async () => {
    const noSendRes = await runCli([
      'inbox', 'draft', 'approve', 'example.com', '55', '12', '--no-send', '--output', 'json',
    ]);
    expect(noSendRes.code).toBe(0);
    const noSendBody = JSON.parse(noSendRes.stdout) as { ok: boolean; draft: { approval_status: string } };
    expect(noSendBody.ok).toBe(true);
    expect(noSendBody.draft.approval_status).toBe('approved');

    const sendRes = await runCli([
      'inbox', 'draft', 'approve', 'example.com', '55', '12', '--yes', '--output', 'json',
    ]);
    expect(sendRes.code).toBe(0);
    const sendBody = JSON.parse(sendRes.stdout) as { ok: boolean; messageId: number };
    expect(sendBody.ok).toBe(true);
    expect(sendBody.messageId).toBe(900);

    approveShouldBlock = true;
    const blockedRes = await runCli([
      'inbox', 'draft', 'approve', 'example.com', '55', '12', '--yes',
    ]);
    expect(blockedRes.code).not.toBe(0);
    expect(blockedRes.stderr).toContain('safety_flags: public_group_ai_draft, forbidden_term');
  });

  test('inbox draft reject sends reason and prints JSON result', async () => {
    const res = await runCli([
      'inbox', 'draft', 'reject', 'example.com', '55', '12', '--reason', 'off-policy promise', '--output', 'json',
    ]);
    expect(res.code).toBe(0);
    const req = requests.find((r) => r.pathname.endsWith('/drafts/12/reject'));
    expect(req?.body).toEqual({ reason: 'off-policy promise' });
    const parsed = JSON.parse(res.stdout) as { ok: boolean; draft: { approval_status: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.draft.approval_status).toBe('rejected');
  });

  test('inbox reply succeeds on Telegram thread where from_email is null', async () => {
    const res = await runCli([
      'inbox', 'reply', 'example.com', '55', '--body', 'Yes, open Billing to renew early.', '--yes', '--output', 'json',
    ]);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as { messageId: number; delivery: { status: string } };
    expect(parsed.messageId).toBe(900);
    expect(parsed.delivery.status).toBe('sent');
    expect(res.stderr).toContain('alice_tg (TG · Public Group)');
  });
});
