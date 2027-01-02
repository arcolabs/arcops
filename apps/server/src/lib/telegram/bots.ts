import type { telegramBots } from '@/db/schema';

export type TelegramBotRow = typeof telegramBots.$inferSelect;

export interface TelegramBotPublic {
  id: number;
  site_id: number;
  org_id: string;
  bot_uid: string;
  bot_username: string | null;
  ingest_mode: 'webhook' | 'polling';
  allowed_chat_ids: number[];
  admin_tg_user_ids: number[];
  forbidden_terms: string[];
  debounce_secs: number;
  max_hold_secs: number;
  can_read_all_group_messages: boolean;
  last_update_id: number;
  status: 'paused' | 'active' | 'error';
  last_error: string | null;
  webhook_path: string;
  has_token: boolean;
  created_at: string;
  updated_at: string;
}

function asNumberList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((v) => (typeof v === 'number' ? v : Number(v)))
    .filter((v) => Number.isFinite(v) && Number.isSafeInteger(v));
}

function asStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

export function telegramWebhookPath(botUid: string): string {
  return `/api/inbox/telegram/webhook/${encodeURIComponent(botUid)}`;
}

export function serializeTelegramBot(row: TelegramBotRow): TelegramBotPublic {
  return {
    id: row.id,
    site_id: row.siteId,
    org_id: row.orgId,
    bot_uid: row.botUid,
    bot_username: row.botUsername,
    ingest_mode: row.ingestMode === 'polling' ? 'polling' : 'webhook',
    allowed_chat_ids: asNumberList(row.allowedChatIdsJson),
    admin_tg_user_ids: asNumberList(row.adminTgUserIdsJson),
    forbidden_terms: asStringList(row.forbiddenTermsJson),
    debounce_secs: row.debounceSecs,
    max_hold_secs: row.maxHoldSecs,
    can_read_all_group_messages: row.canReadAllGroupMessages,
    last_update_id: row.lastUpdateId,
    status: row.status === 'active' || row.status === 'error' ? row.status : 'paused',
    last_error: row.lastError,
    webhook_path: telegramWebhookPath(row.botUid),
    has_token: Boolean(row.encryptedBotToken),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

export function parseIntegerArrayInput(raw: unknown, fieldName: string): number[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${fieldName} must be an array of integers.`);
  }
  const out: number[] = [];
  for (const item of raw) {
    const n =
      typeof item === 'number' ? item : typeof item === 'string' ? Number(item.trim()) : NaN;
    if (!Number.isSafeInteger(n) || n === 0) {
      throw new Error(`${fieldName} must contain non-zero integer IDs.`);
    }
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

export function parseStringArrayInput(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${fieldName} must be an array of strings.`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error(`${fieldName} entries must be strings.`);
    }
    const clean = item.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export function resolveTelegramWebhookBaseUrl(req: {
  headers?: Record<string, unknown>;
}): string | null {
  const configured =
    process.env.ARCOPS_PUBLIC_URL?.trim() ||
    process.env.PUBLIC_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    process.env.BETTER_AUTH_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  const canonicalHost = process.env.CANONICAL_HOST?.trim();
  if (canonicalHost) {
    const clean = canonicalHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return `https://${clean}`;
  }
  const rawHost = req.headers?.['x-forwarded-host'] ?? req.headers?.host;
  const host = typeof rawHost === 'string' ? rawHost.split(',')[0].trim() : '';
  if (!host) return null;
  const rawProto = req.headers?.['x-forwarded-proto'];
  const proto =
    typeof rawProto === 'string' && rawProto.split(',')[0].trim().toLowerCase() === 'http'
      ? 'http'
      : 'https';
  return `${proto}://${host}`;
}
