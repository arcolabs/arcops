import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import crypto from 'crypto';
import { eq } from 'drizzle-orm';
import { telegramBots } from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { isMaintenance } from '@/lib/maintenance-mode';
import type { NextApiRequest, NextApiResponse } from '@/lib/http-types';
import { ingestTelegramUpdates } from '@/lib/telegram/ingest';
import type { TgUpdate } from '@/lib/telegram/ingest-rules';

function headerValue(req: NextApiRequest, name: string): string | null {
  const v = req.headers[name.toLowerCase()];
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v[0] || null;
  return null;
}

function constantTimeSecretEqual(received: string, expected: string): boolean {
  const recBuf = Buffer.from(received, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  return recBuf.length === expBuf.length && crypto.timingSafeEqual(recBuf, expBuf);
}

async function readJsonBody(req: NextApiRequest): Promise<unknown> {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object') {
    return req.body;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

export function createTelegramWebhookHandler(deps: { db?: typeof systemDb } = {}) {
  const db = deps.db ?? systemDb;
  return async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    if (isMaintenance()) {
      return res.status(503).json({ error: 'maintenance' });
    }

    const botUid = typeof req.query.botUid === 'string' ? req.query.botUid.trim() : '';
    if (!botUid) {
      return res.status(400).json({ error: 'missing_bot_uid' });
    }

    const [bot] = await db
      .select({
        id: telegramBots.id,
        webhookSecret: telegramBots.webhookSecret,
        ingestMode: telegramBots.ingestMode,
        status: telegramBots.status,
      })
      .from(telegramBots)
      .where(eq(telegramBots.botUid, botUid))
      .limit(1);

    if (!bot) {
      return res.status(404).json({ error: 'bot_not_found' });
    }

    const secretHeader = headerValue(req, 'x-telegram-bot-api-secret-token') ?? '';
    if (!bot.webhookSecret || !constantTimeSecretEqual(secretHeader, bot.webhookSecret)) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    if (bot.status !== 'active' || bot.ingestMode !== 'webhook') {
      return res.status(200).json({ ok: true, skipped: true, reason: 'bot_not_active_webhook' });
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      return res.status(400).json({ error: 'invalid_json' });
    }

    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof (body as Record<string, unknown>).update_id !== 'number' ||
      !Number.isFinite((body as Record<string, unknown>).update_id)
    ) {
      return res.status(400).json({ error: 'invalid_telegram_update' });
    }

    try {
      const result = await ingestTelegramUpdates(bot.id, [body as TgUpdate], { db });
      return res.status(200).json({ ok: true, result });
    } catch (err) {
      console.error('[telegram webhook] ingest failed:', (err as Error).message);
      return res.status(500).json({ ok: false, error: (err as Error).message });
    }
  };
}

export const routeHandler = createTelegramWebhookHandler();

export const Route = createFileRoute('/api/inbox/telegram/webhook/$botUid')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 1048576 }) },
});
