export const DEFAULT_NEW_THREAD_DAILY_LIMIT = 100;
export const DEFAULT_NEW_THREAD_PACING_SEC = 20;
export const MAX_NEW_THREAD_RECIPIENTS = 10;
export const NEW_THREAD_WINDOW_MS = 24 * 60 * 60 * 1000;

export function newThreadDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.INBOX_NEW_THREAD_DAILY_LIMIT;
  if (raw === undefined || raw === '') return DEFAULT_NEW_THREAD_DAILY_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_NEW_THREAD_DAILY_LIMIT;
  return Math.min(10_000, Math.max(1, Math.floor(parsed)));
}

export function newThreadPacingSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.INBOX_NEW_THREAD_PACING_SEC;
  if (raw === undefined || raw === '') return DEFAULT_NEW_THREAD_PACING_SEC;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_NEW_THREAD_PACING_SEC;
  return Math.min(300, Math.max(0, Math.floor(parsed)));
}

export function computeNewThreadAvailableAt(
  now: Date,
  latestScheduledAt: Date | null,
  pacingSec: number,
): Date {
  if (pacingSec <= 0 || !latestScheduledAt) return now;
  return new Date(Math.max(now.getTime(), latestScheduledAt.getTime() + pacingSec * 1000));
}

export function assertNewThreadRecipientCount(toCount: number, ccCount: number): void {
  if (toCount + ccCount > MAX_NEW_THREAD_RECIPIENTS) {
    throw new Error('too_many_recipients');
  }
}
