// Serialized upsert helper for `site_agent_policies` so concurrent updates
// from the generic `/api/sites/$id/agent-policy` endpoint, the inbox decision
// policy endpoint, and the inbox blocklist helper never overwrite each other's
// keys inside `rate_limits_json` or lose omitted columns.

import { eq } from 'drizzle-orm';

import { siteAgentPolicies } from '@/db/schema';
import { systemDb as db } from '@/lib/db/tenant';

export type SiteAgentPolicyRow = typeof siteAgentPolicies.$inferSelect;
export type SiteAgentPolicyInsert = typeof siteAgentPolicies.$inferInsert;

export type SiteAgentPolicyPatch = {
  autonomyLevel?: SiteAgentPolicyInsert['autonomyLevel'];
  enabledWorkflowsJson?: SiteAgentPolicyInsert['enabledWorkflowsJson'];
  allowedActionsJson?: SiteAgentPolicyInsert['allowedActionsJson'];
  manualOnlyRulesJson?: SiteAgentPolicyInsert['manualOnlyRulesJson'];
  riskThresholdsJson?: SiteAgentPolicyInsert['riskThresholdsJson'];
  tone?: string | null;
  signature?: string | null;
  escalationRulesJson?: SiteAgentPolicyInsert['escalationRulesJson'];
  rateLimitsJson?: SiteAgentPolicyInsert['rateLimitsJson'];
  stageAutomationJson?: SiteAgentPolicyInsert['stageAutomationJson'];
};

const WORKFLOW_OPT_OUT_KEYS = [
  'inbox_triage',
  'cloud_triage',
  'inboxTriage',
  'cloudTriage',
] as const;
const RATE_LIMIT_OPT_OUT_KEYS = [
  'cloudTriage',
  'disableCloudTriage',
  'cloud_triage',
  'disable_cloud_triage',
] as const;

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function validateSiteAgentPolicyPatch(
  patch: SiteAgentPolicyPatch,
): { ok: true } | { ok: false; error: string } {
  if (patch.enabledWorkflowsJson !== undefined && patch.enabledWorkflowsJson !== null) {
    const obj = asPlainObject(patch.enabledWorkflowsJson);
    if (!obj) {
      return { ok: false, error: 'Invalid enabledWorkflowsJson' };
    }
    for (const key of WORKFLOW_OPT_OUT_KEYS) {
      if (key in obj && typeof obj[key] !== 'boolean') {
        return { ok: false, error: 'Invalid enabledWorkflowsJson opt-out value' };
      }
    }
  }

  if (patch.rateLimitsJson !== undefined && patch.rateLimitsJson !== null) {
    const obj = asPlainObject(patch.rateLimitsJson);
    if (!obj) {
      return { ok: false, error: 'Invalid rateLimitsJson' };
    }
    for (const key of RATE_LIMIT_OPT_OUT_KEYS) {
      if (key in obj && typeof obj[key] !== 'boolean') {
        return { ok: false, error: 'Invalid rateLimitsJson opt-out value' };
      }
    }
    if ('inboxDecision' in obj) {
      const dec = asPlainObject(obj.inboxDecision);
      if (!dec) {
        return { ok: false, error: 'Invalid rateLimitsJson inboxDecision' };
      }
      if ('allowApiKeyDirectSend' in dec && typeof dec.allowApiKeyDirectSend !== 'boolean') {
        return { ok: false, error: 'Invalid rateLimitsJson inboxDecision.allowApiKeyDirectSend' };
      }
    }
    if (
      'inboxBlocklist' in obj &&
      (!Array.isArray(obj.inboxBlocklist) || obj.inboxBlocklist.some((x) => typeof x !== 'string'))
    ) {
      return { ok: false, error: 'Invalid rateLimitsJson inboxBlocklist' };
    }

    for (const [key, thresholdKey] of [
      ['telegramModeration', 'autoRestrictThreshold'],
      ['discordModeration', 'autoTimeoutThreshold'],
    ] as const) {
      if (!(key in obj)) continue;
      const mod = asPlainObject(obj[key]);
      if (!mod) {
        return { ok: false, error: `Invalid rateLimitsJson ${key}` };
      }
      if (
        'mode' in mod &&
        mod.mode !== 'off' &&
        mod.mode !== 'dry_run' &&
        mod.mode !== 'semi_auto'
      ) {
        return { ok: false, error: `Invalid rateLimitsJson ${key}.mode` };
      }
      if ('piiAutoRedact' in mod && typeof mod.piiAutoRedact !== 'boolean') {
        return { ok: false, error: `Invalid rateLimitsJson ${key}.piiAutoRedact` };
      }
      const autoVal = mod[thresholdKey];
      if (
        thresholdKey in mod &&
        (typeof autoVal !== 'number' ||
          !Number.isFinite(autoVal) ||
          autoVal < 0.8 ||
          autoVal > 0.99)
      ) {
        return { ok: false, error: `Invalid rateLimitsJson ${key}.${thresholdKey}` };
      }
      const flagVal = mod.flagReviewThreshold;
      if (
        'flagReviewThreshold' in mod &&
        (typeof flagVal !== 'number' ||
          !Number.isFinite(flagVal) ||
          flagVal < 0.5 ||
          flagVal > 0.98)
      ) {
        return { ok: false, error: `Invalid rateLimitsJson ${key}.flagReviewThreshold` };
      }
      if (typeof autoVal === 'number' && typeof flagVal === 'number' && flagVal > autoVal) {
        return {
          ok: false,
          error: `Invalid rateLimitsJson ${key}: flagReviewThreshold must be <= ${thresholdKey}`,
        };
      }
    }
  }

  return { ok: true };
}

function mergeJsonObject(currentRaw: unknown, incomingRaw: unknown): Record<string, unknown> {
  const incoming = asPlainObject(incomingRaw);
  if (!incoming) {
    throw new Error('Invalid policy JSON object');
  }
  const current = asPlainObject(currentRaw);
  return current ? { ...current, ...incoming } : { ...incoming };
}

export async function upsertSiteAgentPolicy(
  siteId: number,
  patch: SiteAgentPolicyPatch,
): Promise<SiteAgentPolicyRow> {
  const validation = validateSiteAgentPolicyPatch(patch);
  if (!validation.ok) {
    throw new Error(validation.error);
  }
  return db.transaction(async (tx) => {
    await tx
      .insert(siteAgentPolicies)
      .values({ siteId })
      .onConflictDoNothing({ target: siteAgentPolicies.siteId });

    const [existing] = await tx
      .select()
      .from(siteAgentPolicies)
      .where(eq(siteAgentPolicies.siteId, siteId))
      .limit(1)
      .for('update');

    const updateSet: Partial<SiteAgentPolicyInsert> = {
      updatedAt: new Date(),
    };

    if (patch.autonomyLevel !== undefined) {
      updateSet.autonomyLevel = patch.autonomyLevel;
    }
    if (patch.enabledWorkflowsJson !== undefined && patch.enabledWorkflowsJson !== null) {
      updateSet.enabledWorkflowsJson = mergeJsonObject(
        existing?.enabledWorkflowsJson,
        patch.enabledWorkflowsJson,
      ) as SiteAgentPolicyInsert['enabledWorkflowsJson'];
    }
    if (patch.allowedActionsJson !== undefined && patch.allowedActionsJson !== null) {
      updateSet.allowedActionsJson = patch.allowedActionsJson;
    }
    if (patch.manualOnlyRulesJson !== undefined && patch.manualOnlyRulesJson !== null) {
      updateSet.manualOnlyRulesJson = patch.manualOnlyRulesJson;
    }
    if (patch.riskThresholdsJson !== undefined && patch.riskThresholdsJson !== null) {
      updateSet.riskThresholdsJson = patch.riskThresholdsJson;
    }
    if (patch.tone !== undefined) {
      updateSet.tone = patch.tone;
    }
    if (patch.signature !== undefined) {
      updateSet.signature = patch.signature;
    }
    if (patch.escalationRulesJson !== undefined && patch.escalationRulesJson !== null) {
      updateSet.escalationRulesJson = patch.escalationRulesJson;
    }
    if (patch.stageAutomationJson !== undefined) {
      updateSet.stageAutomationJson = patch.stageAutomationJson;
    }

    if (patch.rateLimitsJson !== undefined && patch.rateLimitsJson !== null) {
      updateSet.rateLimitsJson = mergeJsonObject(
        existing?.rateLimitsJson,
        patch.rateLimitsJson,
      ) as SiteAgentPolicyInsert['rateLimitsJson'];
    }

    const [policy] = await tx
      .update(siteAgentPolicies)
      .set(updateSet)
      .where(eq(siteAgentPolicies.siteId, siteId))
      .returning();

    return policy;
  });
}
