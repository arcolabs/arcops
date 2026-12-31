// Per-site policy for async Layer-2 inbound email decisions (Gemini Decision 2).
// Stored in `site_agent_policies.rate_limits_json.inboxDecision` (zero extra DDL).
// Defaults to `profile: 'off'` and `autoSuppressNoise: false` (score-only safe rollout).

import { eq } from 'drizzle-orm';

import { siteAgentPolicies } from '@/db/schema';
import { systemDb as db } from '@/lib/db/tenant';

export type InboxDecisionProfile = 'off' | 'lead_gen' | 'saas_support';

export type InboxDecisionPolicy = {
  profile: InboxDecisionProfile;
  autoSuppressNoise: boolean;
  suppressNoiseThreshold: number;
  urgentSeverityThreshold: number;
  allowApiKeyDirectSend: boolean;
};

export const DEFAULT_INBOX_DECISION_POLICY: InboxDecisionPolicy = {
  profile: 'off',
  autoSuppressNoise: false,
  suppressNoiseThreshold: 0.92,
  urgentSeverityThreshold: 2.2,
  allowApiKeyDirectSend: false,
};

export function isApiKeyRequest(req: any): boolean {
  return (
    req?.apiKey != null ||
    req?.user?.viaToken === true ||
    req?.org?.source === 'ba-key' ||
    req?.org?.source === 'ts-token'
  );
}

export function isAttributableHumanEmail(email: unknown): email is string {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('api-key:') || lower.startsWith('system:')) return false;
  return true;
}

export function resolveHumanApproverEmail(req: any): string | null {
  if (isApiKeyRequest(req) || req?.shareLink != null) return null;
  if (!isAttributableHumanEmail(req?.user?.email)) return null;
  return req.user.email.trim();
}

export function isHumanApprovedDraft(draft: {
  approvalStatus?: string | null;
  approvedAt?: Date | string | null;
  approvedByEmail?: string | null;
}): boolean {
  if (draft.approvalStatus !== 'approved') return false;
  if (draft.approvedAt == null) return false;
  return isAttributableHumanEmail(draft.approvedByEmail);
}

export function isHumanApprovedSentDraft(draft: {
  approvalStatus?: string | null;
  sentAt?: Date | string | null;
  approvedAt?: Date | string | null;
  approvedByEmail?: string | null;
}): boolean {
  if (draft.approvalStatus !== 'sent') return false;
  if (draft.sentAt == null) return false;
  if (draft.approvedAt == null) return false;
  return isAttributableHumanEmail(draft.approvedByEmail);
}

export function hasAllowApiKeyDirectSendField(rateLimitsJson: unknown): boolean {
  const root = asPlainObject(rateLimitsJson);
  if (!root || !('inboxDecision' in root)) return false;
  const decision = asPlainObject(root.inboxDecision);
  if (!decision) return false;
  return 'allowApiKeyDirectSend' in decision;
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function readInboxDecisionPolicy(rateLimitsJson: unknown): InboxDecisionPolicy {
  const root = asPlainObject(rateLimitsJson);
  const raw = asPlainObject(root?.inboxDecision);
  if (!raw) return { ...DEFAULT_INBOX_DECISION_POLICY };

  const profile: InboxDecisionProfile =
    raw.profile === 'lead_gen' || raw.profile === 'saas_support' || raw.profile === 'off'
      ? raw.profile
      : DEFAULT_INBOX_DECISION_POLICY.profile;

  const autoSuppressNoise =
    typeof raw.autoSuppressNoise === 'boolean'
      ? raw.autoSuppressNoise
      : DEFAULT_INBOX_DECISION_POLICY.autoSuppressNoise;

  const suppressNoiseThreshold =
    typeof raw.suppressNoiseThreshold === 'number'
      ? clampNumber(
          raw.suppressNoiseThreshold,
          0.8,
          0.99,
          DEFAULT_INBOX_DECISION_POLICY.suppressNoiseThreshold,
        )
      : DEFAULT_INBOX_DECISION_POLICY.suppressNoiseThreshold;

  const urgentSeverityThreshold =
    typeof raw.urgentSeverityThreshold === 'number'
      ? clampNumber(
          raw.urgentSeverityThreshold,
          1.5,
          2.9,
          DEFAULT_INBOX_DECISION_POLICY.urgentSeverityThreshold,
        )
      : DEFAULT_INBOX_DECISION_POLICY.urgentSeverityThreshold;

  const allowApiKeyDirectSend =
    typeof raw.allowApiKeyDirectSend === 'boolean'
      ? raw.allowApiKeyDirectSend
      : DEFAULT_INBOX_DECISION_POLICY.allowApiKeyDirectSend;

  return {
    profile,
    autoSuppressNoise,
    suppressNoiseThreshold,
    urgentSeverityThreshold,
    allowApiKeyDirectSend,
  };
}

export function mergeInboxDecisionPolicy(
  current: InboxDecisionPolicy,
  patch: Partial<InboxDecisionPolicy>,
): InboxDecisionPolicy {
  const profile: InboxDecisionProfile =
    patch.profile === 'lead_gen' || patch.profile === 'saas_support' || patch.profile === 'off'
      ? patch.profile
      : current.profile;

  return {
    profile,
    autoSuppressNoise:
      typeof patch.autoSuppressNoise === 'boolean'
        ? patch.autoSuppressNoise
        : current.autoSuppressNoise,
    suppressNoiseThreshold:
      typeof patch.suppressNoiseThreshold === 'number'
        ? clampNumber(patch.suppressNoiseThreshold, 0.8, 0.99, current.suppressNoiseThreshold)
        : current.suppressNoiseThreshold,
    urgentSeverityThreshold:
      typeof patch.urgentSeverityThreshold === 'number'
        ? clampNumber(patch.urgentSeverityThreshold, 1.5, 2.9, current.urgentSeverityThreshold)
        : current.urgentSeverityThreshold,
    allowApiKeyDirectSend:
      typeof patch.allowApiKeyDirectSend === 'boolean'
        ? patch.allowApiKeyDirectSend
        : current.allowApiKeyDirectSend,
  };
}

export async function getSiteInboxDecisionPolicy(siteId: number): Promise<InboxDecisionPolicy> {
  const [row] = await db
    .select({ rateLimitsJson: siteAgentPolicies.rateLimitsJson })
    .from(siteAgentPolicies)
    .where(eq(siteAgentPolicies.siteId, siteId))
    .limit(1);
  return readInboxDecisionPolicy(row?.rateLimitsJson ?? null);
}

export async function updateSiteInboxDecisionPolicy(
  siteId: number,
  patch: Partial<InboxDecisionPolicy>,
): Promise<InboxDecisionPolicy> {
  return db.transaction(async (tx) => {
    // Ensure the row exists before FOR UPDATE so concurrent first-time writes
    // serialize on the row lock instead of overwriting each other's JSON keys.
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

    const baseJson = asPlainObject(row?.rateLimitsJson) ?? {};
    const current = readInboxDecisionPolicy(baseJson);
    const next = mergeInboxDecisionPolicy(current, patch);
    const mergedJson = { ...baseJson, inboxDecision: next };

    await tx
      .update(siteAgentPolicies)
      .set({
        rateLimitsJson: mergedJson,
        updatedAt: new Date(),
      })
      .where(eq(siteAgentPolicies.siteId, siteId));

    return next;
  });
}
