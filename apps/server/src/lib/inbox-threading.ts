export const EMAIL_CLOSED_SUBJECT_FALLBACK_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const GENERIC_EMAIL_SUBJECTS = new Set([
  'hi',
  'hello',
  'hey',
  'help',
  'support',
  'question',
  'inquiry',
  'issue',
  'problem',
  'test',
  'feedback',
  'billing',
  'invoice',
  'urgent',
  '你好',
  '咨询',
  '问题',
  '帮助',
]);

export function threadHasExternalParticipant(
  existingParticipants: string[],
  inboundFromEmail: string,
): boolean {
  const from = inboundFromEmail.trim().toLowerCase();
  return (
    Boolean(from) &&
    existingParticipants.some((participant) => participant.trim().toLowerCase() === from)
  );
}

/** Return true for generic single-word email subjects unsuitable for headerless fallback merging. */
export function isGenericEmailSubject(normSubject: string): boolean {
  const cleaned = normSubject
    .trim()
    .toLowerCase()
    .replace(/[\p{P}~～\s]+$/gu, '')
    .trim();
  if (!cleaned) return false;
  return GENERIC_EMAIL_SUBJECTS.has(cleaned);
}

/** Return true when a thread is marked as spam via status or classification. */
export function isSpamThread(
  thread: { status?: string | null; classification?: string | null } | null | undefined,
): boolean {
  return Boolean(thread && (thread.status === 'spam' || thread.classification === 'spam'));
}

/** Return true when a thread is eligible for headerless subject-fallback matching. */
export function canSubjectFallbackMatchThread(
  thread: {
    channel?: string | null;
    channelContextJson?: { guest?: boolean; email_verified?: boolean } | null;
    status?: string | null;
    classification?: string | null;
    lastMessageAt: Date | string;
  },
  now: Date = new Date(),
): boolean {
  if (thread.channel !== undefined && thread.channel !== null && thread.channel !== 'email') {
    return false;
  }
  if (
    thread.channelContextJson?.guest === true ||
    thread.channelContextJson?.email_verified === false
  ) {
    return false;
  }
  if (isSpamThread(thread)) return false;
  if (thread.status === 'closed') {
    const lastMs =
      thread.lastMessageAt instanceof Date
        ? thread.lastMessageAt.getTime()
        : new Date(thread.lastMessageAt).getTime();
    if (!Number.isFinite(lastMs)) return false;
    return lastMs >= now.getTime() - EMAIL_CLOSED_SUBJECT_FALLBACK_WINDOW_MS;
  }
  return true;
}
