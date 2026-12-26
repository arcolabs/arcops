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
};

export const DEFAULT_INBOX_DECISION_POLICY: InboxDecisionPolicy = {
  profile: 'off',
  autoSuppressNoise: false,
  suppressNoiseThreshold: 0.92,
  urgentSeverityThreshold: 2.2,
};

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

  return {
    profile,
    autoSuppressNoise,
    suppressNoiseThreshold,
    urgentSeverityThreshold,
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
