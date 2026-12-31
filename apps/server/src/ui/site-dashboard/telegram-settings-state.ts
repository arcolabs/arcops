import type { TelegramBotPublic } from '@/ui/query-options';

export function parseTelegramIdListInput(raw: string, fieldLabel: string): number[] {
  const parts = raw
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: number[] = [];
  for (const part of parts) {
    if (!/^-?\d+$/.test(part)) {
      throw new Error(`${fieldLabel} must contain valid integer IDs (got "${part}").`);
    }
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n === 0) {
      throw new Error(`${fieldLabel} must contain non-zero safe integer IDs.`);
    }
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

export function parseTelegramTermsInput(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[,\n]+/)) {
    const clean = part.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

export function formatTelegramIdList(ids: number[]): string {
  return ids.join(', ');
}

export function formatTelegramTerms(terms: string[]): string {
  return terms.join(', ');
}

export function validateTelegramTimingWindow(debounceSecs: number, maxHoldSecs: number): void {
  if (!Number.isInteger(debounceSecs) || debounceSecs < 5 || debounceSecs > 300) {
    throw new Error('Debounce window must be an integer between 5 and 300 seconds.');
  }
  if (!Number.isInteger(maxHoldSecs) || maxHoldSecs < debounceSecs || maxHoldSecs > 600) {
    throw new Error('Max hold window must be an integer between debounce seconds and 600 seconds.');
  }
}

export function telegramBotConfigVersion(bot: {
  id: number;
  updated_at: string;
  allowed_chat_ids: readonly number[];
}): string {
  return JSON.stringify([bot.id, bot.updated_at, bot.allowed_chat_ids]);
}

export function isTelegramBotPermissionReportCurrent(
  entry: { version: string; report: { chats: readonly unknown[] } } | undefined,
  currentVersion: string,
): boolean {
  return Boolean(entry && entry.version === currentVersion);
}

export function telegramBotPrivacyReadyForGroups(
  bot: Pick<TelegramBotPublic, 'can_read_all_group_messages' | 'allowed_chat_ids'>,
): {
  monitorsGroups: boolean;
  ready: boolean;
  label: string;
} {
  const monitorsGroups = bot.allowed_chat_ids.some((id) => id < 0);
  if (bot.can_read_all_group_messages) {
    return {
      monitorsGroups,
      ready: true,
      label: 'Privacy Mode disabled · Group-ready',
    };
  }
  return {
    monitorsGroups,
    ready: !monitorsGroups,
    label: monitorsGroups
      ? 'Privacy Mode ON · Disable /setprivacy in @BotFather before activating groups'
      : 'Privacy Mode ON · DM-only unless /setprivacy is disabled',
  };
}
