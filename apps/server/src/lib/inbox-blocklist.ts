// Per-site sender & domain blocklist for Business Email (useopendesk/opendesk pattern).
// Stored in `site_agent_policies.rate_limits_json.inboxBlocklist` (zero DDL migration).
// Blocked inbound emails land directly in `status = 'spam'` with `unread_for_ops = false`
// and never trigger Lark notifications or employee wakeups.

import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  agentJobs,
  inboxDrafts,
  inboxMessages,
  inboxThreads,
  siteAgentPolicies,
} from '@/db/schema';
import { systemDb as db } from '@/lib/db/tenant';

export const MAX_BLOCKLIST_PATTERNS = 500;

export function normalizeBlockPattern(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.length > 254) return null;
  if (cleaned.startsWith('@')) {
    const domain = cleaned.slice(1);
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? `@${domain}` : null;
  }
  const atIndex = cleaned.indexOf('@');
  if (atIndex > 0) {
    const domain = cleaned.slice(atIndex + 1);
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? cleaned : null;
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(cleaned)) {
    return `@${cleaned}`;
  }
  return null;
}

export function readInboxBlocklistFromJson(rateLimitsJson: unknown): string[] {
  if (!rateLimitsJson || typeof rateLimitsJson !== 'object' || Array.isArray(rateLimitsJson)) {
    return [];
  }
  const raw = (rateLimitsJson as Record<string, unknown>).inboxBlocklist;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = normalizeBlockPattern(item);
    if (norm && !out.includes(norm)) out.push(norm);
    if (out.length >= MAX_BLOCKLIST_PATTERNS) break;
  }
  return out;
}

export function isSenderBlocked(fromEmail: string, blocklist: readonly string[]): boolean {
  const email = fromEmail.trim().toLowerCase();
  if (!email || blocklist.length === 0) return false;
  const atIdx = email.lastIndexOf('@');
  const domain = atIdx >= 0 ? email.slice(atIdx + 1) : '';
  for (const pattern of blocklist) {
    const norm = pattern.toLowerCase();
    if (norm === email) return true;
    if (norm.startsWith('@') && domain) {
      const blockedDomain = norm.slice(1);
      if (domain === blockedDomain || domain.endsWith(`.${blockedDomain}`)) {
        return true;
      }
    }
  }
  return false;
}

export async function getSiteInboxBlocklist(siteId: number): Promise<string[]> {
  const [row] = await db
    .select({ rateLimitsJson: siteAgentPolicies.rateLimitsJson })
    .from(siteAgentPolicies)
    .where(eq(siteAgentPolicies.siteId, siteId))
    .limit(1);
  return readInboxBlocklistFromJson(row?.rateLimitsJson ?? null);
}

export async function updateSiteInboxBlocklist(params: {
  siteId: number;
  action: 'block' | 'unblock';
  pattern: string;
  markExistingSpam?: boolean;
}): Promise<{ blocklist: string[]; markedSpamCount: number }> {
  const { siteId, action, pattern, markExistingSpam = true } = params;
  const norm = normalizeBlockPattern(pattern);
  if (!norm) {
    throw new Error('Invalid email address or @domain.com pattern.');
  }

  return db.transaction(async (tx) => {
    // Ensure the row exists before FOR UPDATE so concurrent first-time writes
    // serialize on the row lock instead of overwriting sibling JSON keys.
    await tx
      .insert(siteAgentPolicies)
      .values({ siteId, rateLimitsJson: {} })
      .onConflictDoNothing({ target: siteAgentPolicies.siteId });

    const [row] = await tx
      .select({ rateLimitsJson: siteAgentPolicies.rateLimitsJson })
      .from(siteAgentPolicies)
      .where(eq(siteAgentPolicies.siteId, siteId))
      .limit(1)
      .for('update');

    const current = readInboxBlocklistFromJson(row?.rateLimitsJson ?? null);
    let next: string[];
    if (action === 'block') {
      next = current.includes(norm) ? current : [...current, norm].slice(-MAX_BLOCKLIST_PATTERNS);
    } else {
      next = current.filter((item) => item !== norm);
    }

    const baseJson =
      row?.rateLimitsJson &&
      typeof row.rateLimitsJson === 'object' &&
      !Array.isArray(row.rateLimitsJson)
        ? (row.rateLimitsJson as Record<string, unknown>)
        : {};
    const mergedJson = { ...baseJson, inboxBlocklist: next };

    await tx
      .update(siteAgentPolicies)
      .set({
        rateLimitsJson: mergedJson,
        updatedAt: new Date(),
      })
      .where(eq(siteAgentPolicies.siteId, siteId));

    let markedSpamCount = 0;
    if (action === 'block' && markExistingSpam) {
      const now = new Date();
      const isDomain = norm.startsWith('@');
      const likeSuffix = isDomain ? `%${norm}` : norm;
      const updated = await tx
        .update(inboxThreads)
        .set({
          status: 'spam',
          unreadForOps: false,
          snoozedUntil: null,
          classification: 'spam',
          classificationReason: 'sender_blocklist',
        })
        .where(
          and(
            eq(inboxThreads.siteId, siteId),
            sql`${inboxThreads.status} != 'spam'`,
            sql`${isDomain ? sql`LOWER((SELECT m.from_email FROM ${inboxMessages} m WHERE m.thread_id = ${inboxThreads.id} AND m.site_id = ${siteId} AND m.direction = 'inbound' ORDER BY m.received_at DESC, m.id DESC LIMIT 1)) LIKE ${likeSuffix}` : sql`LOWER((SELECT m.from_email FROM ${inboxMessages} m WHERE m.thread_id = ${inboxThreads.id} AND m.site_id = ${siteId} AND m.direction = 'inbound' ORDER BY m.received_at DESC, m.id DESC LIMIT 1)) = ${norm}`}`,
          ),
        )
        .returning({ id: inboxThreads.id });
      markedSpamCount = updated.length;
      if (updated.length > 0) {
        const spammedIds = updated.map((r) => r.id);
        await tx
          .update(inboxDrafts)
          .set({ sentAt: now })
          .where(
            and(
              eq(inboxDrafts.siteId, siteId),
              inArray(inboxDrafts.threadId, spammedIds),
              isNull(inboxDrafts.sentAt),
            ),
          );
        await tx
          .update(agentJobs)
          .set({
            status: 'canceled',
            errorMessage: 'thread_spam',
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(agentJobs.siteId, siteId),
              inArray(agentJobs.threadId, spammedIds),
              eq(agentJobs.status, 'queued'),
              isNotNull(agentJobs.triggerMessageId),
              eq(agentJobs.manualOverride, false),
            ),
          );
      }
    }

    return { blocklist: next, markedSpamCount };
  });
}
