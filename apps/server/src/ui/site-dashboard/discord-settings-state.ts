const SNOWFLAKE_RE = /^\d{15,22}$/;

export interface DiscordGuildChannelItem {
  id: string;
  name: string | null;
  type: number;
  parent_id: string | null;
  position: number;
}

export interface DiscordGuildRoleItem {
  id: string;
  name: string;
  permissions: string;
  position: number;
  managed: boolean;
}

export interface GroupedDiscordChannels {
  categories: DiscordGuildChannelItem[];
  forums: DiscordGuildChannelItem[];
  textChannels: DiscordGuildChannelItem[];
}

export function isValidSnowflakeInput(value: string): boolean {
  return SNOWFLAKE_RE.test(value.trim());
}

export function parseDiscordSnowflakeInput(raw: string, label: string): string {
  const clean = raw.trim();
  if (!SNOWFLAKE_RE.test(clean)) {
    throw new Error(`${label} must be a 15-22 digit Discord snowflake ID.`);
  }
  return clean;
}

export function parseDiscordSnowflakeListInput(raw: string, label: string): string[] {
  const tokens = raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const token of tokens) {
    if (!SNOWFLAKE_RE.test(token)) {
      throw new Error(`Invalid Discord ID "${token}" in ${label}. Expected 15-22 digits.`);
    }
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

export function formatDiscordIdList(ids: readonly string[] | null | undefined): string {
  return Array.isArray(ids) ? ids.join(', ') : '';
}

export function parseDiscordTermsInput(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[\n,;]+/)) {
    const clean = part.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export function formatDiscordTerms(terms: readonly string[] | null | undefined): string {
  return Array.isArray(terms) ? terms.join(', ') : '';
}

export function validateDiscordTimingWindow(debounceSecs: number, maxHoldSecs: number): void {
  if (!Number.isInteger(debounceSecs) || debounceSecs < 5 || debounceSecs > 300) {
    throw new Error('Debounce seconds must be an integer between 5 and 300.');
  }
  if (!Number.isInteger(maxHoldSecs) || maxHoldSecs < debounceSecs || maxHoldSecs > 600) {
    throw new Error('Max hold seconds must be an integer >= debounce and <= 600.');
  }
}

export function discordBotConfigVersion(bot: {
  id: number;
  guild_id: string;
  updated_at: string;
  ticket_category_ids: readonly string[];
  forum_channel_ids: readonly string[];
  public_channel_ids: readonly string[];
  guard_only_channel_ids: readonly string[];
  ticket_panel_channel_id: string | null;
}): string {
  return JSON.stringify([
    bot.id,
    bot.guild_id,
    bot.updated_at,
    bot.ticket_category_ids,
    bot.forum_channel_ids,
    bot.public_channel_ids,
    bot.guard_only_channel_ids,
    bot.ticket_panel_channel_id,
  ]);
}

export function isDiscordBotPermissionReportCurrent(
  entry: { version: string; report: { channels: readonly unknown[] } } | undefined,
  currentVersion: string,
): boolean {
  return Boolean(entry && entry.version === currentVersion);
}

export function groupDiscordGuildChannels(
  channels: readonly DiscordGuildChannelItem[],
): GroupedDiscordChannels {
  const sorted = [...channels].sort(
    (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.id.localeCompare(b.id),
  );
  const categories: DiscordGuildChannelItem[] = [];
  const forums: DiscordGuildChannelItem[] = [];
  const textChannels: DiscordGuildChannelItem[] = [];

  for (const ch of sorted) {
    if (ch.type === 4) {
      categories.push(ch);
    } else if (ch.type === 15) {
      forums.push(ch);
    } else if (ch.type === 0 || ch.type === 5) {
      textChannels.push(ch);
    }
  }

  return { categories, forums, textChannels };
}

export function toggleStringId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

export function formatDiscordBotRoutingSummary(bot: {
  ticket_category_ids: readonly string[];
  forum_channel_ids: readonly string[];
  public_channel_ids: readonly string[];
  guard_only_channel_ids: readonly string[];
  staff_role_ids: readonly string[];
  trusted_role_ids: readonly string[];
}): string {
  const parts: string[] = [];
  if (bot.ticket_category_ids.length > 0)
    parts.push(`${bot.ticket_category_ids.length} ticket cat`);
  if (bot.public_channel_ids.length > 0) parts.push(`${bot.public_channel_ids.length} public ch`);
  if (bot.forum_channel_ids.length > 0) parts.push(`${bot.forum_channel_ids.length} forum`);
  if (bot.guard_only_channel_ids.length > 0)
    parts.push(`${bot.guard_only_channel_ids.length} guard-only`);
  if (bot.staff_role_ids.length > 0) parts.push(`${bot.staff_role_ids.length} staff role`);
  if (bot.trusted_role_ids.length > 0) parts.push(`${bot.trusted_role_ids.length} trusted role`);
  return parts.length > 0 ? parts.join(' · ') : 'No channels selected yet';
}

export function formatDiscordPermissionLabel(permission: string): string {
  return permission
    .toLowerCase()
    .split('_')
    .map((part) => (part ? `${part[0]!.toUpperCase()}${part.slice(1)}` : ''))
    .join(' ');
}
