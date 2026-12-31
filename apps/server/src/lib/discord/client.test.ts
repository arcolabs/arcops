import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  discordBots,
  discordCustomerLinks,
  discordInboundBuffers,
  discordMessagesSeen,
  inboxOutboundDeliveries,
  inboxThreads,
} from '@/db/schema';
import {
  banGuildMember,
  bulkDeleteChannelMessages,
  createThreadFromMessage,
  DiscordApiError,
  DiscordPartialSendError,
  editOriginalInteractionResponse,
  getCurrentBotUser,
  respondToInteraction,
  sanitizeDiscordThreadName,
  sendChannelMessage,
  splitDiscordMessageChunks,
  timeoutGuildMember,
} from './client';
import { mapDiscordSendError } from './delivery';

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('Discord REST v10 client & schema', () => {
  test('splitDiscordMessageChunks chunks long text safely under 2000 chars', () => {
    const para = 'A'.repeat(1200) + '\n' + 'B'.repeat(1200);
    const chunks = splitDiscordMessageChunks(para);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.length).toBeLessThanOrEqual(2000);
    expect(chunks[1]!.length).toBeLessThanOrEqual(2000);
    expect(sanitizeDiscordThreadName('line1\nline2\t' + 'x'.repeat(150)).length).toBe(100);
  });

  test('getCurrentBotUser sends Bot authorization header', async () => {
    let seenAuth = '';
    const res = await getCurrentBotUser('SECRET_TOKEN', {
      fetchFn: async (_url, init) => {
        seenAuth = (init?.headers as Record<string, string>).Authorization;
        return jsonRes({ id: '123456789012345678', username: 'arcops_bot', bot: true });
      },
    });
    expect(seenAuth).toBe('Bot SECRET_TOKEN');
    expect(res.id).toBe('123456789012345678');
  });

  test('sendChannelMessage attaches message_reference only on first chunk', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const content = 'X'.repeat(1500) + '\n' + 'Y'.repeat(1500);
    const sent = await sendChannelMessage(
      'TOK',
      '999',
      { content, replyToMessageId: '555' },
      {
        fetchFn: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body ?? '{}')));
          return jsonRes({ id: String(100 + bodies.length), channel_id: '999' });
        },
      },
    );
    expect(sent).toHaveLength(2);
    expect(bodies[0]!.message_reference).toEqual({
      message_id: '555',
      fail_if_not_exists: false,
    });
    expect(bodies[1]!.message_reference).toBeUndefined();
  });

  test('createThreadFromMessage truncates title to 100 chars', async () => {
    let sentBody: Record<string, unknown> = {};
    const th = await createThreadFromMessage(
      'TOK',
      '100',
      '200',
      { name: 'Title '.repeat(30) },
      {
        fetchFn: async (_url, init) => {
          sentBody = JSON.parse(String(init?.body ?? '{}'));
          return jsonRes({ id: '300', type: 11, parent_id: '100' });
        },
      },
    );
    expect(th.id).toBe('300');
    expect(String(sentBody.name).length).toBeLessThanOrEqual(100);
  });

  test('bulkDeleteChannelMessages handles single msg and 50034 >14d fallback', async () => {
    const calls: string[] = [];
    const single = await bulkDeleteChannelMessages('TOK', '10', ['111'], {
      fetchFn: async (url, init) => {
        calls.push(`${init?.method} ${url}`);
        return new Response(null, { status: 204 });
      },
    });
    expect(single).toEqual({ deletedIds: ['111'], failedIds: [] });
    expect(calls[0]).toContain('DELETE');

    const fallbackCalls: string[] = [];
    const fallback = await bulkDeleteChannelMessages('TOK', '10', ['201', '202'], {
      fetchFn: async (url, init) => {
        fallbackCalls.push(`${init?.method} ${url}`);
        if (String(url).endsWith('/bulk-delete')) {
          return jsonRes({ code: 50034, message: 'Messages older than 14 days' }, 400);
        }
        if (String(url).endsWith('/202')) {
          return jsonRes({ code: 10008, message: 'Unknown Message' }, 404);
        }
        return new Response(null, { status: 204 });
      },
    });
    expect(fallback).toEqual({ deletedIds: ['201', '202'], failedIds: [] });
    expect(fallbackCalls.some((c) => c.includes('/messages/201'))).toBe(true);
  });

  test('timeoutGuildMember, banGuildMember, and 429 retry_after parsing never leak token', async () => {
    let methodSeen = '';
    await timeoutGuildMember(
      'SUPER_SECRET',
      '1',
      '2',
      new Date('2026-12-27T00:00:00.000Z'),
      'spam',
      {
        fetchFn: async (_url, init) => {
          methodSeen = String(init?.method);
          return jsonRes({ roles: [] });
        },
      },
    );
    expect(methodSeen).toBe('PATCH');

    await banGuildMember(
      'SUPER_SECRET',
      '1',
      '2',
      { deleteMessageSeconds: 3600 },
      {
        fetchFn: async (_url, init) => {
          methodSeen = String(init?.method);
          return new Response(null, { status: 204 });
        },
      },
    );
    expect(methodSeen).toBe('PUT');

    let caught: DiscordApiError | null = null;
    try {
      await getCurrentBotUser('SUPER_SECRET', {
        fetchFn: async () => jsonRes({ message: 'Rate limited', retry_after: 2.3 }, 429),
      });
    } catch (err) {
      caught = err as DiscordApiError;
    }
    expect(caught).toBeInstanceOf(DiscordApiError);
    expect(caught?.retryAfterSecs).toBe(3);
    expect(caught?.message).not.toContain('SUPER_SECRET');
  });

  test('schema and migration 0129 define Discord tables, indexes, and widened checks', () => {
    expect(getTableConfig(discordBots).indexes.map((i) => i.config.name)).toContain(
      'discord_bots_bot_uid_uq',
    );
    expect(getTableConfig(discordMessagesSeen).primaryKeys[0]?.getName()).toBe(
      'discord_messages_seen_pk',
    );
    expect(getTableConfig(discordInboundBuffers).indexes.map((i) => i.config.name)).toContain(
      'discord_inbound_buffers_active_uq',
    );
    expect(getTableConfig(discordCustomerLinks).indexes.map((i) => i.config.name)).toContain(
      'discord_customer_links_site_user_uq',
    );
    expect(getTableConfig(inboxThreads).indexes.map((i) => i.config.name)).toContain(
      'inbox_threads_conversation_active_uq',
    );
    expect(getTableConfig(inboxOutboundDeliveries).checks.length).toBeGreaterThan(0);

    const migration = readFileSync(
      join(import.meta.dir, '../../db/migrations/0129_discord_omnichannel_inbox.sql'),
      'utf8',
    );
    expect(migration).toContain("IN ('email', 'telegram', 'discord')");
    expect(migration).toContain("IN ('resend', 'cloudflare_email', 'telegram', 'discord')");
    expect(migration).toContain('CREATE UNIQUE INDEX "inbox_threads_conversation_active_uq"');
    expect(migration).toContain('discord_bots_org_site_fk');
    expect(migration).toContain(
      'ON "discord_inbound_buffers" USING btree ("bot_id","conversation_key","discord_user_id")',
    );
  });

  test('B6: partial failure on chunk 2 throws DiscordPartialSendError mapped to unknown non-retryable', async () => {
    const content = 'A'.repeat(1500) + '\n' + 'B'.repeat(1500);
    let calls = 0;
    let caught: unknown = null;
    try {
      await sendChannelMessage(
        'TOK',
        '999',
        { content },
        {
          fetchFn: async () => {
            calls += 1;
            if (calls === 1) {
              return jsonRes({ id: '1001', channel_id: '999' });
            }
            return jsonRes({ message: 'Rate limited', retry_after: 2 }, 429);
          },
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DiscordPartialSendError);
    expect((caught as DiscordPartialSendError).sentMessages.map((m) => m.id)).toEqual(['1001']);
    const mapped = mapDiscordSendError(caught);
    expect(mapped.code).toBe('discord_partial_send');
    expect(mapped.outcome).toBe('unknown');
    expect(mapped.retryable).toBe(false);
    expect(mapped.evidence?.providerMessageId).toBe('1001');
  });

  test('B3: respondToInteraction and editOriginalInteractionResponse redact interactionToken from errors', async () => {
    const secretTok = 'SUPER_SECRET_INTERACTION_TOKEN_12345';

    let callbackErr: DiscordApiError | null = null;
    try {
      await respondToInteraction(
        '987654321',
        secretTok,
        { type: 4, data: { content: 'ok' } },
        {
          fetchFn: async () => jsonRes({ code: 10062, message: 'Unknown interaction' }, 404),
        },
      );
    } catch (err) {
      callbackErr = err as DiscordApiError;
    }
    expect(callbackErr).toBeInstanceOf(DiscordApiError);
    expect(callbackErr?.path).toBe('/interactions/987654321/<redacted>/callback');
    expect(callbackErr?.path).not.toContain(secretTok);
    expect(callbackErr?.message).not.toContain(secretTok);

    let editErr: DiscordApiError | null = null;
    try {
      await editOriginalInteractionResponse(
        '1122334455',
        secretTok,
        { content: 'updated' },
        {
          fetchFn: async () => jsonRes({ code: 50027, message: 'Invalid Webhook Token' }, 401),
        },
      );
    } catch (err) {
      editErr = err as DiscordApiError;
    }
    expect(editErr).toBeInstanceOf(DiscordApiError);
    expect(editErr?.path).toBe('/webhooks/1122334455/<redacted>/messages/@original');
    expect(editErr?.path).not.toContain(secretTok);
    expect(editErr?.message).not.toContain(secretTok);
  });
});
