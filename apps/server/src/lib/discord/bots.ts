import type { discordBots } from '@/db/schema';

export type DiscordBotRow = typeof discordBots.$inferSelect;

export interface DiscordBotPublic {
  id: number;
  site_id: number;
  org_id: string;
  bot_uid: string;
  application_id: string | null;
  bot_username: string | null;
  guild_id: string;
  ticket_category_ids: string[];
  forum_channel_ids: string[];
  public_channel_ids: string[];
  guard_only_channel_ids: string[];
  ticket_panel_channel_id: string | null;
  staff_role_ids: string[];
  trusted_role_ids: string[];
  admin_discord_user_ids: string[];
  forbidden_terms: string[];
  auto_thread_on_reply: boolean;
  debounce_secs: number;
  max_hold_secs: number;
  status: 'paused' | 'active' | 'error';
  last_error: string | null;
  has_token: boolean;
  created_at: string;
  updated_at: string;
}

const SNOWFLAKE_RE = /^\d{15,22}$/;

function asStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

export function isValidDiscordSnowflake(value: unknown): value is string {
  return typeof value === 'string' && SNOWFLAKE_RE.test(value.trim());
}

export function parseSnowflakeId(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`${fieldName} must be a Discord snowflake ID string.`);
  }
  const clean = raw.trim();
  if (!SNOWFLAKE_RE.test(clean)) {
    throw new Error(`${fieldName} must be a 15-22 digit Discord snowflake ID.`);
  }
  return clean;
}

export function parseSnowflakeArrayInput(raw: unknown, fieldName: string): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${fieldName} must be an array of Discord snowflake ID strings.`);
  }
  const out: string[] = [];
  for (const item of raw) {
    const clean = parseSnowflakeId(item, fieldName);
    if (!out.includes(clean)) out.push(clean);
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

export function serializeDiscordBot(row: DiscordBotRow): DiscordBotPublic {
  return {
    id: row.id,
    site_id: row.siteId,
    org_id: row.orgId,
    bot_uid: row.botUid,
    application_id: row.applicationId,
    bot_username: row.botUsername,
    guild_id: row.guildId,
    ticket_category_ids: asStringList(row.ticketCategoryIdsJson),
    forum_channel_ids: asStringList(row.forumChannelIdsJson),
    public_channel_ids: asStringList(row.publicChannelIdsJson),
    guard_only_channel_ids: asStringList(row.guardOnlyChannelIdsJson),
    ticket_panel_channel_id: row.ticketPanelChannelId,
    staff_role_ids: asStringList(row.staffRoleIdsJson),
    trusted_role_ids: asStringList(row.trustedRoleIdsJson),
    admin_discord_user_ids: asStringList(row.adminDiscordUserIdsJson),
    forbidden_terms: asStringList(row.forbiddenTermsJson),
    auto_thread_on_reply: row.autoThreadOnReply,
    debounce_secs: row.debounceSecs,
    max_hold_secs: row.maxHoldSecs,
    status: row.status === 'active' || row.status === 'error' ? row.status : 'paused',
    last_error: row.lastError,
    has_token: Boolean(row.encryptedBotToken),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}
