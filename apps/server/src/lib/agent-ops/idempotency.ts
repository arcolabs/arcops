import crypto from 'crypto';

export function weeklyReviewKey(weekStartIso: string): string {
  return `weekly_review:${weekStartIso.slice(0, 10)}`;
}

export function emailEventKey(messageId: string): string {
  return `email:${messageId.trim().toLowerCase()}`;
}

export function telegramEventKey(chatId: string | number, messageId: string | number): string {
  return `telegram:${chatId}:${messageId}`;
}

export function hashPayload(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
