import { and, eq, inArray, sql } from 'drizzle-orm';

import {
  isBootstrapFirstAdminUser,
  isSelfHostedMode,
  PLATFORM_ADMIN_ORG_ID_SETTING_KEY,
} from '@/lib/auth-policy';
import { systemDb } from '@/lib/db/tenant';
import { codingReceiptCostUsd, realCostUsd } from '@/lib/workspace-usage-costs';
import {
  ARCOPS_STARTER_V2_LEGACY_MONTHLY_AMOUNT_CENTS,
  parseComplimentaryOrgIds,
  parseProductLimitOverrides,
  readBillingV2Enabled,
  resolveWorkspaceTierMeta,
  resolveWorkspaceV2TierMeta,
  type WorkspacePlanTierV2,
} from '@/lib/platform-billing/contracts';
import {
  createOrg,
  normalizeName,
  OrgCreateError,
  type CreateOrgInput,
  type CreatedOrg,
} from '@/lib/org-admin';
import { member, organization, platformBillingEvents, sites } from '@/db/schema';

export { parseProductLimitOverrides, resolveWorkspaceTierMeta };

export interface UserWorkspace {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  role: string;
  siteCount: number;
}

export type WorkspaceState =
  | { status: 'ready'; workspace: UserWorkspace; workspaces: UserWorkspace[] }
  | { status: 'onboarding' }
  | { status: 'selection_required'; workspaces: UserWorkspace[] };

type Executor = {
  execute: (query: any) => Promise<unknown>;
};

async function listMemberships(executor: Executor, baUserId: string): Promise<UserWorkspace[]> {
  return (await executor.execute(sql`
    SELECT
      o.id,
      o.name,
      o.slug,
      o.logo,
      m.role,
      COUNT(s.id) FILTER (WHERE s.archived_at IS NULL)::int AS "siteCount"
    FROM member m
    INNER JOIN organization o ON o.id = m.organization_id
    LEFT JOIN sites s ON s.org_id = o.id
    WHERE m.user_id = ${baUserId}
    GROUP BY o.id, o.name, o.slug, o.logo, m.role, m.created_at
    ORDER BY o.created_at ASC
  `)) as UserWorkspace[];
}

function stateFromMemberships(
  memberships: UserWorkspace[],
  activeOrganizationId?: string | null,
): WorkspaceState {
  if (memberships.length === 0) return { status: 'onboarding' };

  if (activeOrganizationId) {
    const active = memberships.find((workspace) => workspace.id === activeOrganizationId);
    if (active) return { status: 'ready', workspace: active, workspaces: memberships };
  }

  if (memberships.length === 1) {
    return { status: 'ready', workspace: memberships[0], workspaces: memberships };
  }

  return { status: 'selection_required', workspaces: memberships };
}

export async function resolveWorkspaceState(
  baUserId: string,
  activeOrganizationId?: string | null,
): Promise<WorkspaceState> {
  const memberships = await listMemberships(systemDb, baUserId);
  return stateFromMemberships(memberships, activeOrganizationId);
}

export interface ProvisionWorkspaceDeps {
  transaction?: <T>(fn: (tx: Executor) => Promise<T>) => Promise<T>;
  createOrgFn?: typeof createOrg;
  env?: Record<string, string | undefined>;
}

export async function provisionWorkspaceForUser(
  input: CreateOrgInput,
  baUserId: string,
  activeOrganizationId?: string | null,
  deps: ProvisionWorkspaceDeps = {},
): Promise<{ workspace: UserWorkspace; created: boolean }> {
  const runTransaction =
    deps.transaction ?? (<T>(fn: (tx: Executor) => Promise<T>) => systemDb.transaction(fn));
  const env = deps.env ?? process.env;
  const createOrgFn =
    deps.createOrgFn ??
    ((orgInput: CreateOrgInput, userId: string) => createOrg(orgInput, userId, { env }));

  return runTransaction(async (tx) => {
    // Serialize first-workspace creation per BA user. createOrg uses Better
    // Auth's own transaction for organization + owner membership; holding this
    // advisory lock prevents two concurrent onboarding submissions from each
    // creating a separate workspace before either membership becomes visible.
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${'arcops-onboarding:' + baUserId}))
    `);

    const existing = await listMemberships(tx, baUserId);
    const state = stateFromMemberships(existing, activeOrganizationId);
    if (state.status === 'ready') {
      return { workspace: state.workspace, created: false };
    }
    if (state.status === 'selection_required') {
      return { workspace: state.workspaces[0], created: false };
    }

    const created: CreatedOrg = await createOrgFn(input, baUserId);
    if (isSelfHostedMode(env)) {
      const oldestUsers = (await tx.execute(sql`
        SELECT id FROM "user"
        ORDER BY created_at ASC, id ASC
        LIMIT 1
      `)) as unknown as { id: string }[];
      if (
        isBootstrapFirstAdminUser({
          selfHosted: true,
          userId: baUserId,
          oldestUsers,
        })
      ) {
        await tx.execute(sql`
          INSERT INTO app_settings (key, value)
          VALUES (${PLATFORM_ADMIN_ORG_ID_SETTING_KEY}, ${created.id})
          ON CONFLICT (key) DO NOTHING
        `);
      }
    }

    return {
      workspace: {
        id: created.id,
        name: created.name,
        slug: created.slug,
        logo: null,
        role: created.role,
        siteCount: 0,
      },
      created: true,
    };
  });
}

const MAX_WORKSPACES_PER_USER = 5;

export async function createAdditionalWorkspaceForUser(
  input: CreateOrgInput,
  baUserId: string,
): Promise<UserWorkspace> {
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${'arcops-workspace-create:' + baUserId}))
    `);

    const existing = await listMemberships(tx, baUserId);
    if (existing.length >= MAX_WORKSPACES_PER_USER) {
      throw new OrgCreateError(
        'workspace_limit_reached',
        `An account can create up to ${MAX_WORKSPACES_PER_USER} workspaces.`,
        409,
      );
    }

    const created: CreatedOrg = await createOrg(input, baUserId);
    return {
      id: created.id,
      name: created.name,
      slug: created.slug,
      logo: null,
      role: created.role,
      siteCount: 0,
    };
  });
}

export async function updateWorkspaceName(
  baUserId: string,
  workspaceId: string,
  rawName: unknown,
): Promise<{ id: string; name: string; slug: string; role: string } | null> {
  const name = normalizeName(rawName);
  return systemDb.transaction(async (tx) => {
    const memberships = await tx
      .select({ role: member.role })
      .from(member)
      .where(
        and(
          eq(member.userId, baUserId),
          eq(member.organizationId, workspaceId),
          inArray(member.role, ['owner', 'admin']),
        ),
      )
      .limit(1);
    const membership = memberships[0];
    if (!membership) return null;

    const updated = await tx
      .update(organization)
      .set({ name })
      .where(eq(organization.id, workspaceId))
      .returning({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
      });
    if (!updated[0]) return null;
    return { ...updated[0], role: membership.role };
  });
}

export async function updateWorkspaceLogo(
  baUserId: string,
  workspaceId: string,
  logo: string,
): Promise<{ id: string; name: string; slug: string; logo: string; role: string } | null> {
  return systemDb.transaction(async (tx) => {
    const memberships = await tx
      .select({ role: member.role })
      .from(member)
      .where(
        and(
          eq(member.userId, baUserId),
          eq(member.organizationId, workspaceId),
          inArray(member.role, ['owner', 'admin']),
        ),
      )
      .limit(1);
    const membership = memberships[0];
    if (!membership) return null;

    const updated = await tx
      .update(organization)
      .set({ logo })
      .where(eq(organization.id, workspaceId))
      .returning({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        logo: organization.logo,
      });
    if (!updated[0]?.logo) return null;
    return { ...updated[0], logo: updated[0].logo, role: membership.role };
  });
}

export async function workspaceAdminRole(
  baUserId: string,
  workspaceId: string,
): Promise<string | null> {
  const rows = await systemDb
    .select({ role: member.role })
    .from(member)
    .where(
      and(
        eq(member.userId, baUserId),
        eq(member.organizationId, workspaceId),
        inArray(member.role, ['owner', 'admin']),
      ),
    )
    .limit(1);
  return rows[0]?.role ?? null;
}

export type WorkspaceActionRule = {
  id: string;
  when: string;
  behavior: 'allow' | 'ask';
  createdAt: string;
};

export type WorkspaceCustomSettings = {
  timezone: string;
  resolvedTimezone?: string;
  autoReview: boolean;
  computerExecutionPolicy: 'always_allow' | 'ask_first';
  customRules: WorkspaceActionRule[];
};

export type WorkspaceBillingPreferences = {
  planTier?: 'free_trial' | 'starter' | 'pro';
  creditsBalanceCents: number;
  monthlyAdditionalLimitCents: number | null;
  autoTopUp: {
    enabled: boolean;
    thresholdCents: number;
    amountCents: number;
  };
};

export function parseOrganizationMetadataJson(raw: string | null | undefined): {
  rawObject: Record<string, unknown>;
  settings: WorkspaceCustomSettings;
  billing: WorkspaceBillingPreferences;
} {
  let parsed: Record<string, unknown> = {};
  if (raw && typeof raw === 'string') {
    try {
      const candidate = JSON.parse(raw);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  }
  const rawSettings =
    parsed._arcops_settings && typeof parsed._arcops_settings === 'object'
      ? (parsed._arcops_settings as Record<string, unknown>)
      : {};
  const rawBilling =
    parsed._arcops_billing && typeof parsed._arcops_billing === 'object'
      ? (parsed._arcops_billing as Record<string, unknown>)
      : {};
  const rawAutoTopUp =
    rawBilling.autoTopUp && typeof rawBilling.autoTopUp === 'object'
      ? (rawBilling.autoTopUp as Record<string, unknown>)
      : {};

  const planTier =
    rawBilling.planTier === 'starter' ||
    rawBilling.planTier === 'pro' ||
    rawBilling.planTier === 'free_trial'
      ? rawBilling.planTier
      : undefined;

  const rawCustomRules = Array.isArray(rawSettings.customRules)
    ? rawSettings.customRules
        .map((item): WorkspaceActionRule | null => {
          if (!item || typeof item !== 'object') return null;
          const obj = item as Record<string, unknown>;
          const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
          const when =
            typeof obj.when === 'string' && obj.when.trim() ? obj.when.trim().slice(0, 300) : '';
          const behavior: 'allow' | 'ask' = obj.behavior === 'ask' ? 'ask' : 'allow';
          const createdAt =
            typeof obj.createdAt === 'string' && obj.createdAt
              ? obj.createdAt
              : new Date(0).toISOString();
          if (!id || !when) return null;
          return { id, when, behavior, createdAt };
        })
        .filter((item): item is WorkspaceActionRule => item !== null)
    : [];

  return {
    rawObject: parsed,
    settings: {
      timezone:
        typeof rawSettings.timezone === 'string' && rawSettings.timezone.trim()
          ? rawSettings.timezone.trim().slice(0, 100)
          : 'Auto-detect',
      ...(typeof rawSettings.resolvedTimezone === 'string' && rawSettings.resolvedTimezone.trim()
        ? { resolvedTimezone: rawSettings.resolvedTimezone.trim().slice(0, 100) }
        : {}),
      autoReview: typeof rawSettings.autoReview === 'boolean' ? rawSettings.autoReview : true,
      computerExecutionPolicy:
        rawSettings.computerExecutionPolicy === 'ask_first' ? 'ask_first' : 'always_allow',
      customRules: rawCustomRules,
    },
    billing: {
      ...(planTier ? { planTier } : {}),
      creditsBalanceCents: Math.max(
        0,
        Math.round(Number(rawBilling.creditsBalanceCents ?? 0) || 0),
      ),
      monthlyAdditionalLimitCents:
        typeof rawBilling.monthlyAdditionalLimitCents === 'number' &&
        Number.isFinite(rawBilling.monthlyAdditionalLimitCents) &&
        rawBilling.monthlyAdditionalLimitCents >= 0
          ? Math.round(rawBilling.monthlyAdditionalLimitCents)
          : null,
      autoTopUp: {
        enabled: Boolean(rawAutoTopUp.enabled),
        thresholdCents: Math.max(
          100,
          Math.round(Number(rawAutoTopUp.thresholdCents ?? 500) || 500),
        ),
        amountCents: Math.max(500, Math.round(Number(rawAutoTopUp.amountCents ?? 2000) || 2000)),
      },
    },
  };
}

export async function updateWorkspacePreferences(
  baUserId: string,
  workspaceId: string,
  patch: {
    name?: unknown;
    settings?: {
      timezone?: string;
      resolvedTimezone?: string;
      autoReview?: boolean;
      computerExecutionPolicy?: 'always_allow' | 'ask_first';
      addCustomRule?: {
        when: string;
        behavior: 'allow' | 'ask';
      };
      deleteCustomRuleId?: string;
    };
    billing?: {
      monthlyAdditionalLimitCents?: number | null;
      autoTopUp?: {
        enabled?: boolean;
        thresholdCents?: number;
        amountCents?: number;
      };
    };
  },
): Promise<{
  id: string;
  name: string;
  slug: string;
  role: string;
  settings: WorkspaceCustomSettings;
  billing: WorkspaceBillingPreferences;
} | null> {
  const nextName = patch.name !== undefined ? normalizeName(patch.name) : undefined;
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${`arcops-workspace-topup:${workspaceId}`}))
    `);
    const memberships = await tx
      .select({ role: member.role })
      .from(member)
      .where(
        and(
          eq(member.userId, baUserId),
          eq(member.organizationId, workspaceId),
          inArray(member.role, ['owner', 'admin']),
        ),
      )
      .limit(1);
    const membership = memberships[0];
    if (!membership) return null;

    const [orgRow] = await tx
      .select({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        metadata: organization.metadata,
      })
      .from(organization)
      .where(eq(organization.id, workspaceId))
      .for('update')
      .limit(1);
    if (!orgRow) return null;

    const current = parseOrganizationMetadataJson(orgRow.metadata);
    let nextCustomRules = [...current.settings.customRules];
    if (patch.settings?.deleteCustomRuleId) {
      nextCustomRules = nextCustomRules.filter((r) => r.id !== patch.settings?.deleteCustomRuleId);
    }
    if (
      patch.settings?.addCustomRule &&
      typeof patch.settings.addCustomRule.when === 'string' &&
      patch.settings.addCustomRule.when.trim()
    ) {
      const cleanedWhen = patch.settings.addCustomRule.when.trim().slice(0, 280);
      const nextBehavior: 'allow' | 'ask' =
        patch.settings.addCustomRule.behavior === 'ask' ? 'ask' : 'allow';
      nextCustomRules = [
        {
          id: `crule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
          when: cleanedWhen,
          behavior: nextBehavior,
          createdAt: new Date().toISOString(),
        },
        ...nextCustomRules.filter((r) => r.when.toLowerCase() !== cleanedWhen.toLowerCase()),
      ].slice(0, 30);
    }

    const nextResolvedTz =
      typeof patch.settings?.resolvedTimezone === 'string' && patch.settings.resolvedTimezone.trim()
        ? patch.settings.resolvedTimezone.trim().slice(0, 100)
        : current.settings.resolvedTimezone;

    const nextSettings: WorkspaceCustomSettings = {
      timezone:
        typeof patch.settings?.timezone === 'string' && patch.settings.timezone.trim()
          ? patch.settings.timezone.trim().slice(0, 100)
          : current.settings.timezone,
      ...(nextResolvedTz ? { resolvedTimezone: nextResolvedTz } : {}),
      autoReview:
        typeof patch.settings?.autoReview === 'boolean'
          ? patch.settings.autoReview
          : current.settings.autoReview,
      computerExecutionPolicy:
        patch.settings?.computerExecutionPolicy === 'ask_first' ||
        patch.settings?.computerExecutionPolicy === 'always_allow'
          ? patch.settings.computerExecutionPolicy
          : current.settings.computerExecutionPolicy,
      customRules: nextCustomRules,
    };

    const nextBilling: WorkspaceBillingPreferences = {
      ...current.billing,
      ...(patch.billing?.monthlyAdditionalLimitCents !== undefined
        ? {
            monthlyAdditionalLimitCents:
              typeof patch.billing.monthlyAdditionalLimitCents === 'number' &&
              Number.isFinite(patch.billing.monthlyAdditionalLimitCents) &&
              patch.billing.monthlyAdditionalLimitCents >= 0
                ? Math.round(patch.billing.monthlyAdditionalLimitCents)
                : null,
          }
        : {}),
      autoTopUp: {
        enabled:
          typeof patch.billing?.autoTopUp?.enabled === 'boolean'
            ? patch.billing.autoTopUp.enabled
            : current.billing.autoTopUp.enabled,
        thresholdCents:
          typeof patch.billing?.autoTopUp?.thresholdCents === 'number' &&
          Number.isFinite(patch.billing.autoTopUp.thresholdCents) &&
          patch.billing.autoTopUp.thresholdCents >= 100
            ? Math.round(patch.billing.autoTopUp.thresholdCents)
            : current.billing.autoTopUp.thresholdCents,
        amountCents:
          typeof patch.billing?.autoTopUp?.amountCents === 'number' &&
          Number.isFinite(patch.billing.autoTopUp.amountCents) &&
          patch.billing.autoTopUp.amountCents >= 500
            ? Math.round(patch.billing.autoTopUp.amountCents)
            : current.billing.autoTopUp.amountCents,
      },
    };

    const rawBilling =
      current.rawObject._arcops_billing && typeof current.rawObject._arcops_billing === 'object'
        ? (current.rawObject._arcops_billing as Record<string, unknown>)
        : {};
    const nextMetadata = JSON.stringify({
      ...current.rawObject,
      _arcops_settings: nextSettings,
      _arcops_billing: {
        ...rawBilling,
        ...nextBilling,
      },
    });

    const [updated] = await tx
      .update(organization)
      .set({
        ...(nextName !== undefined ? { name: nextName } : {}),
        metadata: nextMetadata,
      })
      .where(eq(organization.id, workspaceId))
      .returning({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
      });
    if (!updated) return null;
    return {
      ...updated,
      role: membership.role,
      settings: nextSettings,
      billing: nextBilling,
    };
  });
}

export async function applyWorkspaceCreditTopup(
  orgId: string,
  checkoutSessionId: string,
  amountCents: number,
): Promise<{ applied: boolean; creditsBalanceCents: number }> {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return { applied: false, creditsBalanceCents: 0 };
  }
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${`arcops-workspace-topup:${orgId}`}))
    `);
    const [orgRow] = await tx
      .select({ metadata: organization.metadata })
      .from(organization)
      .where(eq(organization.id, orgId))
      .for('update')
      .limit(1);
    if (!orgRow) return { applied: false, creditsBalanceCents: 0 };

    const current = parseOrganizationMetadataJson(orgRow.metadata);
    const rawBilling =
      current.rawObject._arcops_billing && typeof current.rawObject._arcops_billing === 'object'
        ? (current.rawObject._arcops_billing as Record<string, unknown>)
        : {};
    const appliedIds = Array.isArray(rawBilling.appliedTopupSessionIds)
      ? rawBilling.appliedTopupSessionIds.filter((x): x is string => typeof x === 'string')
      : [];
    if (appliedIds.includes(checkoutSessionId)) {
      return { applied: false, creditsBalanceCents: current.billing.creditsBalanceCents };
    }

    const now = new Date();
    const [reservedLedger] = await tx
      .insert(platformBillingEvents)
      .values({
        stripeEventId: `topup_payment:${checkoutSessionId}`,
        eventType: 'arcops.credit_topup.applied',
        eventCreatedAt: now,
        livemode: checkoutSessionId.startsWith('cs_live_') || checkoutSessionId.startsWith('pi_'),
        status: 'processed',
        orgId,
        payloadJson: { checkoutSessionId, amountCents },
        receivedAt: now,
        processedAt: now,
      })
      .onConflictDoNothing({ target: platformBillingEvents.stripeEventId })
      .returning({ id: platformBillingEvents.id });
    if (!reservedLedger) {
      return { applied: false, creditsBalanceCents: current.billing.creditsBalanceCents };
    }

    const nextBalance = current.billing.creditsBalanceCents + amountCents;
    const nextMetadata = JSON.stringify({
      ...current.rawObject,
      _arcops_settings: current.settings,
      _arcops_billing: {
        ...rawBilling,
        ...current.billing,
        creditsBalanceCents: nextBalance,
        appliedTopupSessionIds: [...appliedIds, checkoutSessionId],
      },
    });
    await tx.update(organization).set({ metadata: nextMetadata }).where(eq(organization.id, orgId));
    return { applied: true, creditsBalanceCents: nextBalance };
  });
}

export async function disableWorkspaceAutoTopupServerSide(orgId: string): Promise<void> {
  await systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${`arcops-workspace-topup:${orgId}`}))
    `);
    const [orgRow] = await tx
      .select({ metadata: organization.metadata })
      .from(organization)
      .where(eq(organization.id, orgId))
      .for('update')
      .limit(1);
    if (!orgRow) return;
    const current = parseOrganizationMetadataJson(orgRow.metadata);
    const rawBilling =
      current.rawObject._arcops_billing && typeof current.rawObject._arcops_billing === 'object'
        ? (current.rawObject._arcops_billing as Record<string, unknown>)
        : {};
    const nextMetadata = JSON.stringify({
      ...current.rawObject,
      _arcops_settings: current.settings,
      _arcops_billing: {
        ...rawBilling,
        ...current.billing,
        autoTopUp: {
          ...current.billing.autoTopUp,
          enabled: false,
        },
      },
    });
    await tx.update(organization).set({ metadata: nextMetadata }).where(eq(organization.id, orgId));
  });
}

export type WorkspaceUsageSnapshot = {
  plan_tier: 'free_trial' | 'starter' | 'pro';
  plan_name: 'Free' | 'Pro' | 'Ultra' | 'Cloud Free' | 'Starter' | 'Growth' | 'Studio';
  plan_price_monthly_cents: number;
  product_limit: number;
  products_used: number;
  is_complimentary?: boolean;
  weekly_used_percent: number;
  weekly_spent_usd: number;
  weekly_limit_usd: number;
  resets_in_days: number;
  resets_at: string;
  credits_remaining_cents: number;
  monthly_additional_usage_cents: number;
  monthly_additional_limit_cents: number | null;
  auto_top_up: {
    enabled: boolean;
    threshold_cents: number;
    amount_cents: number;
  };
};

export function readMonthlyOverageMap(rawBilling: Record<string, unknown>): Record<string, number> {
  const rawByMonth =
    rawBilling.deductedByMonth &&
    typeof rawBilling.deductedByMonth === 'object' &&
    !Array.isArray(rawBilling.deductedByMonth)
      ? (rawBilling.deductedByMonth as Record<string, unknown>)
      : {};
  const map: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawByMonth)) {
    if (/^\d{4}-\d{2}$/.test(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      map[k] = Math.round(v);
    }
  }
  const scalarKey =
    typeof rawBilling.deductedMonthKey === 'string' ? rawBilling.deductedMonthKey : '';
  const scalarVal =
    typeof rawBilling.deductedMonthlyOverageCents === 'number' &&
    Number.isFinite(rawBilling.deductedMonthlyOverageCents)
      ? Math.max(0, Math.round(rawBilling.deductedMonthlyOverageCents))
      : 0;
  if (scalarKey && /^\d{4}-\d{2}$/.test(scalarKey)) {
    // Reconcile any legacy or scalar-only write against the per-month bucket.
    map[scalarKey] = Math.max(map[scalarKey] ?? 0, scalarVal);
  }
  return map;
}

export function buildMonthlyOverageLedgerPatch(
  rawBilling: Record<string, unknown>,
  monthKey: string,
  nextMonthDeductedCents: number,
): {
  deductedMonthKey: string;
  deductedMonthlyOverageCents: number;
  deductedByMonth: Record<string, number>;
} {
  const currentMap = readMonthlyOverageMap(rawBilling);
  const nextByMonth: Record<string, number> = {
    ...currentMap,
    [monthKey]: Math.max(0, Math.round(nextMonthDeductedCents)),
  };
  const sortedMonths = Object.keys(nextByMonth).sort().reverse().slice(0, 6);
  const prunedByMonth: Record<string, number> = {};
  for (const m of sortedMonths) {
    prunedByMonth[m] = nextByMonth[m]!;
  }
  const latestMonthKey = sortedMonths[0] ?? monthKey;
  return {
    deductedMonthKey: latestMonthKey,
    deductedMonthlyOverageCents: prunedByMonth[latestMonthKey] ?? 0,
    deductedByMonth: prunedByMonth,
  };
}

export async function readWorkspaceUsageAndSettings(
  orgId: string,
  now: Date = new Date(),
  hasActivePaidOrGrantedAccess = false,
  activePaidPlanTier?: 'starter' | 'pro' | null,
  options?: { readOnly?: boolean },
): Promise<{
  settings: WorkspaceCustomSettings;
  usage: WorkspaceUsageSnapshot;
  nonToolWeeklySpentUsd?: number;
}> {
  const dayOfWeek = now.getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;
  const weekStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysSinceMonday, 0, 0, 0),
  );
  const nextWeekStart = new Date(weekStart.getTime() + 7 * 24 * 60 * 60 * 1_000);
  const resetsInDays = Math.max(
    1,
    Math.ceil((nextWeekStart.getTime() - now.getTime()) / (24 * 60 * 60 * 1_000)),
  );
  const weekStartIso = weekStart.toISOString();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
  const monthStartIso = monthStart.toISOString();
  const earlierBoundIso = weekStart < monthStart ? weekStartIso : monthStartIso;

  const [
    orgRows,
    siteCountRows,
    runRows,
    codingRows,
    providerWeekRows,
    providerMonthRows,
    toolLedgerRows,
    grantRows,
    subRows,
  ] = await Promise.all([
    systemDb
      .select({ metadata: organization.metadata })
      .from(organization)
      .where(eq(organization.id, orgId))
      .limit(1),
    systemDb
      .select({ count: sql<number>`count(*)::int` })
      .from(sites)
      .where(and(eq(sites.orgId, orgId), sql`${sites.archivedAt} IS NULL`)),
    systemDb.execute(sql`
      SELECT model, input_tokens_used, output_tokens_used, estimated_cost_usd,
             (started_at >= ${weekStartIso}::timestamptz) AS in_week,
             (started_at >= ${monthStartIso}::timestamptz) AS in_month
      FROM agent_runs
      WHERE org_id = ${orgId}
        AND started_at >= ${earlierBoundIso}::timestamptz
    `),
    systemDb.execute(sql`
      SELECT ch.receipt_json->'agent' AS agent,
             (COALESCE(ch.completed_at, ch.accepted_at, ch.dispatched_at) >= ${weekStartIso}::timestamptz) AS in_week,
             (COALESCE(ch.completed_at, ch.accepted_at, ch.dispatched_at) >= ${monthStartIso}::timestamptz) AS in_month
      FROM coding_handoffs ch
      INNER JOIN sites s ON s.id = ch.site_id
      WHERE s.org_id = ${orgId}
        AND ch.receipt_json IS NOT NULL
        AND COALESCE(ch.completed_at, ch.accepted_at, ch.dispatched_at) >= ${earlierBoundIso}::timestamptz
    `),
    systemDb.execute(sql`
      SELECT COALESCE(
        SUM(
          CASE
            WHEN provider = 'dataforseo' THEN spent_usd * 2
            ELSE spent_usd
          END
        ),
        0
      )::float8 AS usd
      FROM spend_daily_rollups
      WHERE org_id = ${orgId}
        AND usage_day >= ${weekStartIso.slice(0, 10)}::date
    `),
    systemDb.execute(sql`
      SELECT COALESCE(
        SUM(
          CASE
            WHEN provider = 'dataforseo' THEN spent_usd * 2
            ELSE spent_usd
          END
        ),
        0
      )::float8 AS usd
      FROM spend_daily_rollups
      WHERE org_id = ${orgId}
        AND usage_day >= ${monthStartIso.slice(0, 10)}::date
    `),
    systemDb.execute(sql`
      SELECT
        COALESCE(
          SUM(
            CASE
              WHEN created_at >= ${weekStartIso}::timestamptz
              THEN (raw_cost_micros::float8 / 1000000.0) * 2.5
              ELSE 0
            END
          ),
          0
        )::float8 AS week_usd,
        COALESCE(
          SUM(
            CASE
              WHEN created_at >= ${monthStartIso}::timestamptz
              THEN (raw_cost_micros::float8 / 1000000.0) * 2.5
              ELSE 0
            END
          ),
          0
        )::float8 AS month_usd
      FROM tool_usage_ledger
      WHERE org_id = ${orgId}
        AND billing_mode = 'included_quota'
        AND status = 'succeeded'
        AND created_at >= ${earlierBoundIso}::timestamptz
    `),
    systemDb.execute(sql`
      SELECT kind
      FROM platform_product_access_grants
      WHERE org_id = ${orgId}
        AND revoked_at IS NULL
        AND starts_at <= ${now.toISOString()}::timestamptz
        AND expires_at > ${now.toISOString()}::timestamptz
      LIMIT 1
    `),
    systemDb.execute(sql`
      SELECT stripe_price_id, subscription_status
      FROM platform_product_entitlements
      WHERE org_id = ${orgId}
        AND (
          (
            subscription_status = 'trialing'
            AND trial_ends_at IS NOT NULL
            AND trial_ends_at > ${now.toISOString()}::timestamptz
          )
          OR (
            subscription_status = 'active'
            AND current_period_end IS NOT NULL
            AND current_period_end > ${now.toISOString()}::timestamptz
          )
          OR (
            subscription_status = 'past_due'
            AND grace_until IS NOT NULL
            AND grace_until > ${now.toISOString()}::timestamptz
          )
        )
      ORDER BY updated_at DESC
    `),
  ]);

  const parsed = parseOrganizationMetadataJson(orgRows[0]?.metadata ?? null);
  const productsUsed = Number(siteCountRows[0]?.count ?? 0);

  const extractRows = <T>(res: unknown): T[] =>
    (Array.isArray(res) ? res : ((res as { rows?: T[] })?.rows ?? [])) as T[];

  const runs = extractRows<{
    model: string | null;
    input_tokens_used: number | null;
    output_tokens_used: number | null;
    estimated_cost_usd: number | null;
    in_week: boolean;
    in_month: boolean;
  }>(runRows);
  const codings = extractRows<{
    agent: Record<string, unknown> | null;
    in_week: boolean;
    in_month: boolean;
  }>(codingRows);
  const providerWeek = extractRows<{ usd: number | null }>(providerWeekRows);
  const providerMonth = extractRows<{ usd: number | null }>(providerMonthRows);
  const toolLedgerSpend = extractRows<{ week_usd: number | null; month_usd: number | null }>(
    toolLedgerRows,
  );

  const toolLedgerWeekUsd = Number(toolLedgerSpend[0]?.week_usd ?? 0);
  let nonToolWeeklySpentUsd = Number(providerWeek[0]?.usd ?? 0);
  let weeklySpentUsd = nonToolWeeklySpentUsd + toolLedgerWeekUsd;
  let monthlySpentUsd =
    Number(providerMonth[0]?.usd ?? 0) + Number(toolLedgerSpend[0]?.month_usd ?? 0);
  let weeklyRunCount = 0;
  for (const r of runs) {
    const rawCost = realCostUsd({
      model: r.model,
      inputTokens: r.input_tokens_used,
      outputTokens: r.output_tokens_used,
      estimatedCostUsd: r.estimated_cost_usd,
    });
    const hasActivity =
      (r.input_tokens_used ?? 0) > 0 ||
      (r.output_tokens_used ?? 0) > 0 ||
      (r.estimated_cost_usd ?? 0) > 0;
    const cost = hasActivity ? Math.max(rawCost * 2, 0.03) : 0;
    if (r.in_week) {
      nonToolWeeklySpentUsd += cost;
      weeklySpentUsd += cost;
      weeklyRunCount += 1;
    }
    if (r.in_month) {
      monthlySpentUsd += cost;
    }
  }
  for (const c of codings) {
    const rawCoding = codingReceiptCostUsd(c.agent);
    const cost = Math.max(rawCoding * 2, 0.08);
    if (c.in_week) {
      nonToolWeeklySpentUsd += cost;
      weeklySpentUsd += cost;
    }
    if (c.in_month) monthlySpentUsd += cost;
  }

  const activeGrants = extractRows<{ kind: string }>(grantRows);
  const activeSubs = extractRows<{ stripe_price_id: string | null; subscription_status: string }>(
    subRows,
  );
  const starterPriceId = process.env.ARCOPS_STRIPE_PRICE_STARTER_MONTHLY?.trim();
  const billingV2Enabled = readBillingV2Enabled();
  const starterV2PriceId = process.env.ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY?.trim();
  const legacyStarterV2PriceIds = new Set(
    (process.env.ARCOPS_STRIPE_PRICE_STARTER_V2_LEGACY_MONTHLY ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const growthV2PriceId = process.env.ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY?.trim();
  const studioV2PriceId = process.env.ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY?.trim();

  const matchedCurrentStarterV2 = activeSubs.some(
    (sub) => Boolean(starterV2PriceId) && sub.stripe_price_id === starterV2PriceId,
  );
  const matchedLegacyStarterV2 = activeSubs.some((sub) =>
    Boolean(sub.stripe_price_id && legacyStarterV2PriceIds.has(sub.stripe_price_id)),
  );
  const resolvedV2SubTier: WorkspacePlanTierV2 | null = !billingV2Enabled
    ? null
    : activeSubs.some((sub) => studioV2PriceId && sub.stripe_price_id === studioV2PriceId)
      ? 'studio_v2'
      : activeSubs.some((sub) => growthV2PriceId && sub.stripe_price_id === growthV2PriceId)
        ? 'growth_v2'
        : matchedCurrentStarterV2 || matchedLegacyStarterV2
          ? 'starter_v2'
          : null;

  const dbSubTier: 'starter' | 'pro' | null =
    activeSubs.length === 0
      ? null
      : resolvedV2SubTier === 'starter_v2'
        ? 'starter'
        : resolvedV2SubTier === 'growth_v2' || resolvedV2SubTier === 'studio_v2'
          ? 'pro'
          : activeSubs.some((sub) => !starterPriceId || sub.stripe_price_id !== starterPriceId)
            ? 'pro'
            : 'starter';
  const hasComplimentaryOrgGrant = parseComplimentaryOrgIds(
    process.env.ARCOPS_COMPLIMENTARY_ORG_IDS,
  ).has(orgId);
  const hasGrantedOrPaidAccess =
    hasActivePaidOrGrantedAccess ||
    hasComplimentaryOrgGrant ||
    activeGrants.length > 0 ||
    activeSubs.length > 0;

  const planTier: 'free_trial' | 'starter' | 'pro' =
    (billingV2Enabled && resolvedV2SubTier
      ? resolvedV2SubTier === 'starter_v2'
        ? 'starter'
        : 'pro'
      : null) ??
    activePaidPlanTier ??
    (activeGrants.length > 0 || hasComplimentaryOrgGrant ? 'pro' : null) ??
    dbSubTier ??
    (hasGrantedOrPaidAccess ? (parsed.billing.planTier ?? 'pro') : 'free_trial');

  const legacyTierMeta = resolveWorkspaceTierMeta(planTier, orgId);
  const v2Meta =
    billingV2Enabled && resolvedV2SubTier
      ? resolveWorkspaceV2TierMeta(resolvedV2SubTier, orgId)
      : null;
  const rawBillingPreMeta =
    parsed.rawObject._arcops_billing && typeof parsed.rawObject._arcops_billing === 'object'
      ? (parsed.rawObject._arcops_billing as Record<string, unknown>)
      : {};
  const persistedSubAmountCents =
    typeof rawBillingPreMeta.subscriptionAmountCents === 'number' &&
    Number.isInteger(rawBillingPreMeta.subscriptionAmountCents) &&
    rawBillingPreMeta.subscriptionAmountCents > 0
      ? rawBillingPreMeta.subscriptionAmountCents
      : null;
  const tierMeta = v2Meta
    ? {
        ...legacyTierMeta,
        plan_name: v2Meta.plan_name,
        plan_price_monthly_cents:
          persistedSubAmountCents ??
          (resolvedV2SubTier === 'starter_v2' && matchedLegacyStarterV2 && !matchedCurrentStarterV2
            ? ARCOPS_STARTER_V2_LEGACY_MONTHLY_AMOUNT_CENTS
            : v2Meta.plan_price_monthly_cents),
        product_limit: v2Meta.product_limit,
      }
    : {
        ...legacyTierMeta,
        plan_price_monthly_cents:
          planTier !== 'free_trial' && persistedSubAmountCents !== null
            ? persistedSubAmountCents
            : legacyTierMeta.plan_price_monthly_cents,
      };

  const rawPercent = Math.round((weeklySpentUsd / tierMeta.weekly_limit_usd) * 100);
  const weeklyUsedPercent = Math.min(
    100,
    weeklyRunCount > 0 && rawPercent === 0 ? 1 : Math.max(0, rawPercent),
  );

  // Idempotent weekly overage deduction against top-up credit balance +
  // calendar-month additional usage ledger.
  const currentMonthKey = monthStartIso.slice(0, 7);
  const weeklyOverageCents = Math.round(
    Math.max(0, weeklySpentUsd - tierMeta.weekly_limit_usd) * 100,
  );
  const rawBillingObj =
    parsed.rawObject._arcops_billing && typeof parsed.rawObject._arcops_billing === 'object'
      ? (parsed.rawObject._arcops_billing as Record<string, unknown>)
      : {};
  const prevDeductedWeek =
    typeof rawBillingObj.deductedWeekStartIso === 'string'
      ? rawBillingObj.deductedWeekStartIso
      : '';
  const prevDeductedCents =
    prevDeductedWeek === weekStartIso &&
    typeof rawBillingObj.deductedWeeklyOverageCents === 'number'
      ? Math.max(0, Math.round(rawBillingObj.deductedWeeklyOverageCents))
      : 0;
  let effectiveMonthlyAdditionalCents = readMonthlyOverageMap(rawBillingObj)[currentMonthKey] ?? 0;
  let effectiveCreditsBalanceCents = parsed.billing.creditsBalanceCents;
  if (
    !options?.readOnly &&
    weeklyOverageCents > prevDeductedCents &&
    effectiveCreditsBalanceCents > 0
  ) {
    try {
      const txRes = await systemDb.transaction(async (tx) => {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(hashtext(${`arcops-workspace-topup:${orgId}`}))
        `);
        const [lockedOrg] = await tx
          .select({ metadata: organization.metadata })
          .from(organization)
          .where(eq(organization.id, orgId))
          .for('update')
          .limit(1);
        if (!lockedOrg) {
          return {
            balanceCents: effectiveCreditsBalanceCents,
            monthlyCents: effectiveMonthlyAdditionalCents,
          };
        }
        const lockedParsed = parseOrganizationMetadataJson(lockedOrg.metadata);
        const lockedRawBilling =
          lockedParsed.rawObject._arcops_billing &&
          typeof lockedParsed.rawObject._arcops_billing === 'object'
            ? (lockedParsed.rawObject._arcops_billing as Record<string, unknown>)
            : {};
        const lockedPrevWeek =
          typeof lockedRawBilling.deductedWeekStartIso === 'string'
            ? lockedRawBilling.deductedWeekStartIso
            : '';
        const lockedPrevDeducted =
          lockedPrevWeek === weekStartIso &&
          typeof lockedRawBilling.deductedWeeklyOverageCents === 'number'
            ? Math.max(0, Math.round(lockedRawBilling.deductedWeeklyOverageCents))
            : 0;
        const lockedPrevMonthlyDeducted =
          readMonthlyOverageMap(lockedRawBilling)[currentMonthKey] ?? 0;
        if (
          weeklyOverageCents <= lockedPrevDeducted ||
          lockedParsed.billing.creditsBalanceCents <= 0
        ) {
          return {
            balanceCents: lockedParsed.billing.creditsBalanceCents,
            monthlyCents: lockedPrevMonthlyDeducted,
          };
        }
        const deltaCents = weeklyOverageCents - lockedPrevDeducted;
        const monthlyLimit = lockedParsed.billing.monthlyAdditionalLimitCents;
        const remainingMonthlyLimit =
          monthlyLimit !== null
            ? Math.max(0, monthlyLimit - lockedPrevMonthlyDeducted)
            : deltaCents;
        const actualDeductedCents = Math.min(
          lockedParsed.billing.creditsBalanceCents,
          remainingMonthlyLimit,
          deltaCents,
        );
        if (actualDeductedCents <= 0) {
          return {
            balanceCents: lockedParsed.billing.creditsBalanceCents,
            monthlyCents: lockedPrevMonthlyDeducted,
          };
        }
        const nextBalance = lockedParsed.billing.creditsBalanceCents - actualDeductedCents;
        const nextMonthlyDeducted = lockedPrevMonthlyDeducted + actualDeductedCents;
        const monthlyPatch = buildMonthlyOverageLedgerPatch(
          lockedRawBilling,
          currentMonthKey,
          nextMonthlyDeducted,
        );
        const updatedMetadata = JSON.stringify({
          ...lockedParsed.rawObject,
          _arcops_settings: lockedParsed.settings,
          _arcops_billing: {
            ...lockedRawBilling,
            ...lockedParsed.billing,
            creditsBalanceCents: nextBalance,
            deductedWeekStartIso: weekStartIso,
            deductedWeeklyOverageCents: lockedPrevDeducted + actualDeductedCents,
            ...monthlyPatch,
          },
        });
        await tx
          .update(organization)
          .set({ metadata: updatedMetadata })
          .where(eq(organization.id, orgId));
        return { balanceCents: nextBalance, monthlyCents: nextMonthlyDeducted };
      });
      effectiveCreditsBalanceCents = txRes.balanceCents;
      effectiveMonthlyAdditionalCents = txRes.monthlyCents;
    } catch {
      // Non-blocking usage read fallback
    }
  }
  const monthlyAdditionalUsageCents = Math.max(effectiveMonthlyAdditionalCents, weeklyOverageCents);

  return {
    settings: parsed.settings,
    nonToolWeeklySpentUsd: Number(nonToolWeeklySpentUsd.toFixed(6)),
    usage: {
      plan_tier: planTier,
      plan_name: tierMeta.plan_name,
      plan_price_monthly_cents: tierMeta.plan_price_monthly_cents,
      product_limit: tierMeta.product_limit,
      products_used: productsUsed,
      is_complimentary: hasComplimentaryOrgGrant,
      weekly_used_percent: weeklyUsedPercent,
      weekly_spent_usd: Number(weeklySpentUsd.toFixed(4)),
      weekly_limit_usd: tierMeta.weekly_limit_usd,
      resets_in_days: resetsInDays,
      resets_at: nextWeekStart.toISOString(),
      credits_remaining_cents: effectiveCreditsBalanceCents,
      monthly_additional_usage_cents: monthlyAdditionalUsageCents,
      monthly_additional_limit_cents: parsed.billing.monthlyAdditionalLimitCents,
      auto_top_up: {
        enabled: parsed.billing.autoTopUp.enabled,
        threshold_cents: parsed.billing.autoTopUp.thresholdCents,
        amount_cents: parsed.billing.autoTopUp.amountCents,
      },
    },
  };
}

export function formatWorkspaceOperatorPolicyRules(
  metadataRaw: string | null | undefined,
  now: Date = new Date(),
): {
  policyLines: string[];
  autoReview: boolean;
  effectiveTimezone: string;
  autoSendEmailReplies: boolean;
} {
  const { settings } = parseOrganizationMetadataJson(metadataRaw);
  const effectiveTimezone =
    settings.timezone && settings.timezone !== 'Auto-detect'
      ? settings.timezone
      : settings.resolvedTimezone || 'America/Los_Angeles';

  let localTimeNote = '';
  try {
    localTimeNote = new Intl.DateTimeFormat('en-US', {
      timeZone: effectiveTimezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(now);
  } catch {
    localTimeNote = now.toISOString();
  }

  const askRules = settings.customRules.filter((r) => r.behavior === 'ask');
  const allowRules = settings.customRules.filter((r) => r.behavior === 'allow');

  const policyLines: string[] = [
    `[Operator Timezone] ${effectiveTimezone} (current operator local time: ${localTimeNote}). Use this timezone for all schedules, dates, and reports.`.slice(
      0,
      290,
    ),
    (settings.autoReview
      ? '[Operator Auto-Review: ON] Before sending emails, publishing X posts, or promoting code work cards, call ask_user_decision to present an A/B/C/D decision card and wait for confirmation, UNLESS a Custom Rule below says [ALLOW AUTOMATICALLY].'
      : '[Operator Auto-Review: OFF] The operator disabled default confirmation prompts; execute requested actions directly unless a Custom Rule below states [ASK FIRST].'
    ).slice(0, 290),
    ...askRules.map((r) =>
      `[Custom Rule — ASK FIRST (Highest Priority)] When Mika wants to "${r.when}": Always call ask_user_decision to ask the operator before executing.`.slice(
        0,
        290,
      ),
    ),
    ...allowRules.map((r) =>
      `[Custom Rule — ALLOW AUTOMATICALLY] When Mika wants to "${r.when}": Pre-authorized by the operator to execute automatically without asking first.`.slice(
        0,
        290,
      ),
    ),
  ];

  const unqualifiedEmailReplyPattern =
    /^(?:always\s+)?(?:(?:auto[- ]?)?reply(?:ing)?\s+to\s+(?:all\s+)?(?:inbound\s+|customer\s+|support\s+)?(?:emails?|mail|threads?|messages?)|send(?:ing)?\s+(?:all\s+)?(?:inbound\s+|customer\s+|support\s+)?(?:email|mail|inbox)\s+replies|自动回复(?:所有|全部)?(?:客户|支持)?邮件)\.?$/i;
  const conditionalScopeQualifierPattern =
    /\b(?:from|to|about|when|if|only|unless|except|subject|matching|containing|tagged)\b|@/i;
  const emailConflictPattern = /email|mail|inbox|reply|respond|message|send|邮件|回信|回复/i;

  const hasAskEmailRule = askRules.some((r) => emailConflictPattern.test(r.when));
  const hasUnqualifiedAllowEmailReplyRule = allowRules.some((r) => {
    const trimmed = r.when.trim();
    return (
      unqualifiedEmailReplyPattern.test(trimmed) && !conditionalScopeQualifierPattern.test(trimmed)
    );
  });
  const autoSendEmailReplies = !hasAskEmailRule && hasUnqualifiedAllowEmailReplyRule;

  return {
    policyLines,
    autoReview: settings.autoReview,
    effectiveTimezone,
    autoSendEmailReplies,
  };
}
