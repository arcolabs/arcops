import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import {
  organization,
  platformProductAccessGrants,
  sites,
  toolCacheEntries,
  toolUsageLedger,
  type ToolActorType,
  type ToolBillingMode,
  type ToolLedgerStatus,
} from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import { ApiError } from '@/lib/api-error';
import { dataForSeoConfigured, readDataForSeoConfig } from '@/lib/dataforseo/client';
import { systemDb } from '@/lib/db/tenant';
import { assertDeliveryUrlAllowed, type LookupFn } from '@/lib/events/url-guard';
import { isSelfHosted } from '@/lib/features/contracts';
import { parseComplimentaryOrgIds } from '@/lib/platform-billing/contracts';
import {
  assertWorkspaceCapability,
  type WorkspaceCapabilityDecision,
} from '@/lib/platform-billing/service';
import {
  buildMonthlyOverageLedgerPatch,
  parseOrganizationMetadataJson,
  readMonthlyOverageMap,
} from '@/lib/workspace-onboarding';

const DEFAULT_CLOUD_TOOL_URL = 'https://arcops.cc';
const CLOUD_PROXY_TIMEOUT_MS = 45_000;
export const TOOL_RESERVATION_TTL_MS = 10 * 60 * 1000;

export class ToolGatewayError extends ApiError {
  constructor(code: string, httpStatus: number, message: string, detail?: Record<string, unknown>) {
    super({ code, httpStatus, message, detail });
    this.name = 'ToolGatewayError';
  }
}

export type ToolUsageReceiptDto = {
  usage_uid: string;
  billing_mode: ToolBillingMode;
  cache_hit: boolean;
  raw_cost_micros: number;
  billed_cents: number;
};

export type ManagedToolRunResult<T> = {
  data: T;
  actualRawCostUsd?: number;
};

export type ExecuteManagedToolInput<T> = {
  orgId: string;
  siteId?: number | null;
  actorType: ToolActorType;
  toolName: string;
  provider: string;
  cacheKey: string;
  cacheTtlSeconds: number;
  estimatedRawCostUsd: number;
  markupMultiplier?: number;
  bypassCache?: boolean;
  requestMeta?: Record<string, unknown>;
  run: () => Promise<ManagedToolRunResult<T> | T>;
};

export type ToolGatewayDeps = {
  db?: typeof systemDb;
  now?: Date;
  isSelfHostedFn?: () => boolean;
  assertCapabilityFn?: (
    orgId: string,
    capability: 'dataforseo_research',
  ) => Promise<WorkspaceCapabilityDecision>;
  complimentaryOrgIdsEnv?: string;
};

function isManagedToolRunResult<T>(value: unknown): value is ManagedToolRunResult<T> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!('data' in value)) return false;
  if ('actualRawCostUsd' in value) return true;
  return Object.keys(value).length === 1;
}

function toMicros(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * 1_000_000);
}

export function computeBilledCents(rawCostUsd: number, markupMultiplier = 2.5): number {
  if (!Number.isFinite(rawCostUsd) || rawCostUsd <= 0) return 0;
  const safeMarkup =
    Number.isFinite(markupMultiplier) && markupMultiplier > 0 ? markupMultiplier : 2.5;
  const scaled = Number((rawCostUsd * safeMarkup * 100).toFixed(6));
  return Math.max(1, Math.ceil(scaled));
}

export function resolveDataForSeoProviderTag(env: NodeJS.ProcessEnv = process.env): string {
  const cfg = readDataForSeoConfig(env);
  return cfg.gateway === 'monid' ? 'monid:dataforseo' : 'dataforseo';
}

export function shouldProxyToolToCloud(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isSelfHosted(env)) return false;
  const toolKey = env.ARCOPS_TOOL_KEY?.trim();
  if (!toolKey) return false;
  const dfsConfig = readDataForSeoConfig(env);
  return !dataForSeoConfigured(dfsConfig);
}

export async function proxyManagedToolToCloud<T>(input: {
  toolName:
    | 'seo.keywords'
    | 'seo.serp'
    | 'authority.summary'
    | 'geo.prompt_probe'
    | 'geo.citation_gap_audit';
  domain: string;
  params?: Record<string, unknown>;
  bypassCache?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  lookup?: LookupFn;
}): Promise<{ data: T; usage: ToolUsageReceiptDto; actualRawCostUsd?: number }> {
  const env = input.env ?? process.env;
  const toolKey = env.ARCOPS_TOOL_KEY?.trim();
  if (!toolKey) {
    throw new ToolGatewayError(
      'cloud_tool_key_missing',
      503,
      'ARCOPS_TOOL_KEY is required to proxy managed tool calls.',
    );
  }
  const baseUrl = (env.ARCOPS_TOOL_URL?.trim() || DEFAULT_CLOUD_TOOL_URL).replace(/\/+$/, '');
  const endpointUrl = `${baseUrl}/api/managed-tools/execute`;
  await assertDeliveryUrlAllowed(endpointUrl, {
    allowOwnDomain: true,
    lookup: input.lookup,
  });

  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(endpointUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${toolKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        tool_name: input.toolName,
        domain: input.domain,
        params: input.params ?? {},
        bypass_cache: Boolean(input.bypassCache),
      }),
      signal: AbortSignal.timeout(CLOUD_PROXY_TIMEOUT_MS),
    });
  } catch {
    throw new ToolGatewayError(
      'cloud_tool_proxy_unreachable',
      502,
      'Failed to reach managed tool cloud proxy.',
    );
  }

  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ToolGatewayError(
      'cloud_tool_proxy_invalid',
      502,
      'Cloud tool proxy returned invalid JSON.',
    );
  }

  if (!response.ok) {
    const errObj =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    const code =
      typeof errObj.code === 'string' ? errObj.code : `cloud_tool_http_${response.status}`;
    const msg =
      typeof errObj.message === 'string'
        ? errObj.message
        : `Cloud tool proxy returned HTTP ${response.status}.`;
    throw new ToolGatewayError(code, response.status, msg);
  }

  const usage = parsed.usage as ToolUsageReceiptDto | undefined;
  const rawMicros = typeof usage?.raw_cost_micros === 'number' ? usage.raw_cost_micros : 0;
  return {
    data: parsed.data as T,
    usage: usage ?? {
      usage_uid: 'tuse_proxy',
      billing_mode: 'byok',
      cache_hit: false,
      raw_cost_micros: rawMicros,
      billed_cents: 0,
    },
    actualRawCostUsd: rawMicros / 1_000_000,
  };
}

async function hasActiveComplimentaryAccessGrant(
  db: typeof systemDb,
  orgId: string,
  siteId: number | null | undefined,
  now: Date,
): Promise<boolean> {
  if (siteId == null) return false;
  const [row] = await db
    .select({ grantUid: platformProductAccessGrants.grantUid })
    .from(platformProductAccessGrants)
    .where(
      and(
        eq(platformProductAccessGrants.orgId, orgId),
        eq(platformProductAccessGrants.siteId, siteId),
        isNull(platformProductAccessGrants.revokedAt),
        lte(platformProductAccessGrants.startsAt, now),
        gt(platformProductAccessGrants.expiresAt, now),
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function adjustWorkspaceCreditBalanceInTx(
  tx: DBOrTx,
  input: {
    orgId: string;
    deltaCents: number; // negative = deduct, positive = refund
    monthKey: string;
    requireBalance?: boolean;
    monthlyAdditionalLimitCents?: number | null;
  },
): Promise<{ ok: boolean; balanceCents: number; appliedCents: number }> {
  if (input.deltaCents === 0) {
    return { ok: true, balanceCents: 0, appliedCents: 0 };
  }
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(hashtext(${`arcops-workspace-topup:${input.orgId}`}))
  `);
  const [orgRow] = await tx
    .select({ metadata: organization.metadata })
    .from(organization)
    .where(eq(organization.id, input.orgId))
    .for('update')
    .limit(1);
  if (!orgRow) {
    throw new ToolGatewayError('organization_not_found', 404, 'Organization not found.');
  }

  const parsed = parseOrganizationMetadataJson(orgRow.metadata);
  const rawBilling =
    parsed.rawObject._arcops_billing && typeof parsed.rawObject._arcops_billing === 'object'
      ? (parsed.rawObject._arcops_billing as Record<string, unknown>)
      : {};
  const currentBalance = parsed.billing.creditsBalanceCents;
  const deductedByMonth = readMonthlyOverageMap(rawBilling);
  const targetMonthDeducted = deductedByMonth[input.monthKey] ?? 0;

  if (input.deltaCents < 0) {
    const charge = Math.abs(input.deltaCents);
    // Always enforce the live monthly limit from the row-locked organization metadata when configured;
    // only fall back to input.monthlyAdditionalLimitCents for injected capability mocks in unit tests.
    const limit =
      parsed.billing.monthlyAdditionalLimitCents !== null
        ? parsed.billing.monthlyAdditionalLimitCents
        : (input.monthlyAdditionalLimitCents ?? null);
    const remainingLimit = limit !== null ? Math.max(0, limit - targetMonthDeducted) : charge;
    if (input.requireBalance !== false) {
      if (currentBalance < charge || charge > remainingLimit) {
        return { ok: false, balanceCents: currentBalance, appliedCents: 0 };
      }
    }
    const actualCharge = Math.min(currentBalance, remainingLimit, charge);
    if (actualCharge <= 0) {
      return { ok: false, balanceCents: currentBalance, appliedCents: 0 };
    }
    const nextBalance = currentBalance - actualCharge;
    const monthlyUpdate = buildMonthlyOverageLedgerPatch(
      rawBilling,
      input.monthKey,
      targetMonthDeducted + actualCharge,
    );
    const nextMetadata = JSON.stringify({
      ...parsed.rawObject,
      _arcops_settings: parsed.settings,
      _arcops_billing: {
        ...rawBilling,
        ...parsed.billing,
        creditsBalanceCents: nextBalance,
        ...monthlyUpdate,
      },
    });
    await tx
      .update(organization)
      .set({ metadata: nextMetadata })
      .where(eq(organization.id, input.orgId));
    return { ok: true, balanceCents: nextBalance, appliedCents: actualCharge };
  }

  // Refund: update the originating month's bucket while preserving any newer month's active counter.
  const refund = input.deltaCents;
  const nextBalance = currentBalance + refund;
  const monthlyUpdate = buildMonthlyOverageLedgerPatch(
    rawBilling,
    input.monthKey,
    Math.max(0, targetMonthDeducted - refund),
  );
  const nextMetadata = JSON.stringify({
    ...parsed.rawObject,
    _arcops_settings: parsed.settings,
    _arcops_billing: {
      ...rawBilling,
      ...parsed.billing,
      creditsBalanceCents: nextBalance,
      ...monthlyUpdate,
    },
  });
  await tx
    .update(organization)
    .set({ metadata: nextMetadata })
    .where(eq(organization.id, input.orgId));
  return { ok: true, balanceCents: nextBalance, appliedCents: refund };
}

async function reconcileStaleToolReservationsInTx(
  tx: DBOrTx,
  opts: { orgId?: string; now: Date; staleAfterMs?: number },
): Promise<{ reconciled: number; refundedCents: number }> {
  const staleAfterMs = opts.staleAfterMs ?? TOOL_RESERVATION_TTL_MS;
  const cutoff = new Date(opts.now.getTime() - staleAfterMs);
  const filter = opts.orgId
    ? and(
        eq(toolUsageLedger.orgId, opts.orgId),
        eq(toolUsageLedger.status, 'reserved'),
        lt(toolUsageLedger.createdAt, cutoff),
      )
    : and(eq(toolUsageLedger.status, 'reserved'), lt(toolUsageLedger.createdAt, cutoff));

  const staleRows = await tx
    .select({
      id: toolUsageLedger.id,
      usageUid: toolUsageLedger.usageUid,
      orgId: toolUsageLedger.orgId,
      billingMode: toolUsageLedger.billingMode,
      billedCents: toolUsageLedger.billedCents,
      status: toolUsageLedger.status,
      createdAt: toolUsageLedger.createdAt,
    })
    .from(toolUsageLedger)
    .where(filter)
    .for('update', { skipLocked: true })
    .limit(50);

  let reconciled = 0;
  let refundedCents = 0;
  for (const row of staleRows) {
    if (row.status !== 'reserved') continue;
    if (!(row.createdAt instanceof Date) || row.createdAt.getTime() >= cutoff.getTime()) continue;
    let nextStatus: ToolLedgerStatus = 'failed';
    let nextBilledCents = row.billedCents;
    if (row.billingMode === 'credit_charged' && row.billedCents > 0) {
      await adjustWorkspaceCreditBalanceInTx(tx, {
        orgId: row.orgId,
        deltaCents: row.billedCents,
        monthKey: row.createdAt.toISOString().slice(0, 7),
      });
      nextStatus = 'refunded';
      nextBilledCents = 0;
      refundedCents += row.billedCents;
    }
    await tx
      .update(toolUsageLedger)
      .set({
        status: nextStatus,
        billedCents: nextBilledCents,
        completedAt: opts.now,
      })
      .where(
        and(eq(toolUsageLedger.usageUid, row.usageUid), eq(toolUsageLedger.status, 'reserved')),
      );
    reconciled += 1;
  }
  return { reconciled, refundedCents };
}

export async function reconcileStaleToolReservations(
  db: typeof systemDb = systemDb,
  opts: { orgId?: string; now?: Date; staleAfterMs?: number } = {},
): Promise<{ reconciled: number; refundedCents: number }> {
  const now = opts.now ?? new Date();
  return db.transaction((tx) =>
    reconcileStaleToolReservationsInTx(tx, {
      orgId: opts.orgId,
      now,
      staleAfterMs: opts.staleAfterMs,
    }),
  );
}

export async function executeManagedTool<T>(
  input: ExecuteManagedToolInput<T>,
  deps: ToolGatewayDeps = {},
): Promise<{ data: T; usage: ToolUsageReceiptDto }> {
  const db = deps.db ?? systemDb;
  const now = deps.now ?? new Date();
  const markupMultiplier = input.markupMultiplier ?? 2.5;
  const selfHosted = deps.isSelfHostedFn ? deps.isSelfHostedFn() : isSelfHosted();

  // 1. Org-scoped cache lookup (strictly org_id scoped).
  if (!input.bypassCache && input.cacheTtlSeconds > 0) {
    const [cached] = await db
      .select({ payloadJson: toolCacheEntries.payloadJson })
      .from(toolCacheEntries)
      .where(
        and(
          eq(toolCacheEntries.orgId, input.orgId),
          eq(toolCacheEntries.cacheKey, input.cacheKey),
          gt(toolCacheEntries.expiresAt, now),
        ),
      )
      .limit(1);

    if (cached) {
      const usageUid = `tuse_${randomUUID()}`;
      await db.insert(toolUsageLedger).values({
        usageUid,
        orgId: input.orgId,
        siteId: input.siteId ?? null,
        actorType: input.actorType,
        toolName: input.toolName,
        provider: input.provider,
        billingMode: 'cache_hit',
        cacheHit: true,
        rawCostMicros: 0,
        billedCents: 0,
        status: 'succeeded',
        requestMetaJson: input.requestMeta ?? {},
        createdAt: now,
        completedAt: now,
      });

      return {
        data: cached.payloadJson as T,
        usage: {
          usage_uid: usageUid,
          billing_mode: 'cache_hit',
          cache_hit: true,
          raw_cost_micros: 0,
          billed_cents: 0,
        },
      };
    }
  }

  // 2. Determine base eligibility / mode before acquiring workspace lock (avoids advisory lock re-entry).
  let initialMode: 'byok' | 'complimentary' | 'metered';
  let decision: WorkspaceCapabilityDecision | null = null;
  const monthKey = now.toISOString().slice(0, 7);
  const weekStartUtc = (() => {
    const dayOfWeek = now.getUTCDay();
    const daysSinceMonday = (dayOfWeek + 6) % 7;
    return new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() - daysSinceMonday,
        0,
        0,
        0,
      ),
    );
  })();

  if (selfHosted) {
    initialMode = 'byok';
  } else {
    const complimentaryIds = parseComplimentaryOrgIds(
      deps.complimentaryOrgIdsEnv ?? process.env.ARCOPS_COMPLIMENTARY_ORG_IDS,
    );
    const isComplimentary =
      complimentaryIds.has(input.orgId) ||
      (await hasActiveComplimentaryAccessGrant(db, input.orgId, input.siteId, now));

    if (isComplimentary) {
      initialMode = 'complimentary';
    } else {
      const checkCap = deps.assertCapabilityFn ?? assertWorkspaceCapability;
      decision = await checkCap(input.orgId, 'dataforseo_research');
      if (!decision.allowed) {
        throw new ToolGatewayError(decision.code, decision.httpStatus, decision.message);
      }
      initialMode = 'metered';
    }
  }

  // 3. Serialize quota check, billingMode decision, credit deduction, and reserved ledger insert in ONE workspace TX.
  const usageUid = `tuse_${randomUUID()}`;
  const estimatedMicros = toMicros(input.estimatedRawCostUsd);
  let billingMode: ToolBillingMode = initialMode === 'byok' ? 'byok' : 'complimentary';
  let reservedBilledCents = 0;
  let monthlyAdditionalLimitCents: number | null = null;
  let reservedWeeklyHeadroomUsd: number | null = null;

  await db.transaction(async (tx) => {
    if (initialMode === 'metered' && decision?.allowed) {
      if (decision.enforcementEnabled === false) {
        billingMode = 'included_quota';
      } else {
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(hashtext(${`arcops-workspace-topup:${input.orgId}`}))
        `);
        // Recover any expired reservations for this org before summing active quota or charging credits.
        await reconcileStaleToolReservationsInTx(tx, { orgId: input.orgId, now });
        monthlyAdditionalLimitCents = deps.assertCapabilityFn
          ? decision.usage.monthly_additional_limit_cents
          : null;

        // When nonToolWeeklySpentUsd is provided by assertWorkspaceCapability, compute ALL
        // included_quota rows (both succeeded and reserved) from the locked tx view using the exact
        // same billing week window (resets_at - 7d) so concurrent completions or UTC week rollovers
        // never double-count or mix weeks.
        const hasSeparatedBaseSpend =
          typeof decision.nonToolWeeklySpentUsd === 'number' &&
          Number.isFinite(decision.nonToolWeeklySpentUsd);
        const parsedResetsAt = decision.usage.resets_at ? new Date(decision.usage.resets_at) : null;
        const effectiveWeekStartUtc =
          hasSeparatedBaseSpend && parsedResetsAt && Number.isFinite(parsedResetsAt.getTime())
            ? new Date(parsedResetsAt.getTime() - 7 * 24 * 60 * 60 * 1000)
            : weekStartUtc;
        const statusesToSum: ToolLedgerStatus[] = hasSeparatedBaseSpend
          ? ['reserved', 'succeeded']
          : ['reserved'];

        const activeLedgerRows = await tx
          .select({
            billingMode: toolUsageLedger.billingMode,
            status: toolUsageLedger.status,
            rawCostMicros: toolUsageLedger.rawCostMicros,
          })
          .from(toolUsageLedger)
          .where(
            and(
              eq(toolUsageLedger.orgId, input.orgId),
              eq(toolUsageLedger.billingMode, 'included_quota'),
              inArray(toolUsageLedger.status, statusesToSum),
              gte(toolUsageLedger.createdAt, effectiveWeekStartUtc),
            ),
          );

        let ledgerIncludedUsd = 0;
        for (const row of activeLedgerRows) {
          if (row.billingMode && row.billingMode !== 'included_quota') continue;
          if (hasSeparatedBaseSpend) {
            if (row.status === 'reserved' || row.status === 'succeeded') {
              ledgerIncludedUsd += (Number(row.rawCostMicros ?? 0) / 1_000_000) * markupMultiplier;
            }
          } else if (row.status === 'reserved') {
            ledgerIncludedUsd += (Number(row.rawCostMicros ?? 0) / 1_000_000) * markupMultiplier;
          }
        }

        const baseWeeklySpendUsd = hasSeparatedBaseSpend
          ? decision.nonToolWeeklySpentUsd!
          : (decision.usage.weekly_spent_usd ?? 0);
        const effectiveWeeklySpentUsd = baseWeeklySpendUsd + ledgerIncludedUsd;
        if (decision.usage.weekly_limit_usd > 0) {
          reservedWeeklyHeadroomUsd = Math.max(
            0,
            decision.usage.weekly_limit_usd - effectiveWeeklySpentUsd,
          );
        }
        const estimatedRetailUsd =
          Number.isFinite(input.estimatedRawCostUsd) && input.estimatedRawCostUsd > 0
            ? input.estimatedRawCostUsd * markupMultiplier
            : 0;
        const quotaExhausted =
          decision.usage.weekly_used_percent >= 100 ||
          (decision.usage.weekly_limit_usd > 0 &&
            effectiveWeeklySpentUsd + estimatedRetailUsd > decision.usage.weekly_limit_usd);

        if (!quotaExhausted) {
          billingMode = 'included_quota';
        } else {
          billingMode = 'credit_charged';
          reservedBilledCents = computeBilledCents(input.estimatedRawCostUsd, markupMultiplier);
          if (reservedBilledCents > 0) {
            const deducted = await adjustWorkspaceCreditBalanceInTx(tx, {
              orgId: input.orgId,
              deltaCents: -reservedBilledCents,
              monthKey,
              requireBalance: true,
              monthlyAdditionalLimitCents,
            });
            if (!deducted.ok) {
              throw new ToolGatewayError(
                'quota_exhausted',
                402,
                'Insufficient credit balance or monthly usage limit reached for this tool call.',
              );
            }
          }
        }
      }
    }

    await tx.insert(toolUsageLedger).values({
      usageUid,
      orgId: input.orgId,
      siteId: input.siteId ?? null,
      actorType: input.actorType,
      toolName: input.toolName,
      provider: input.provider,
      billingMode,
      cacheHit: false,
      rawCostMicros: estimatedMicros,
      billedCents: reservedBilledCents,
      status: 'reserved',
      requestMetaJson: input.requestMeta ?? {},
      createdAt: now,
    });
  });

  // 4. Execute provider call and atomically settle / idempotently refund.
  let settledData!: T;
  let finalRawCostMicros = estimatedMicros;
  let finalBilledCents = reservedBilledCents;
  let settledCompletedAt = now;

  try {
    const rawResult = await input.run();
    const settled = isManagedToolRunResult<T>(rawResult)
      ? rawResult
      : ({ data: rawResult, actualRawCostUsd: undefined } as ManagedToolRunResult<T>);
    settledData = settled.data;

    const actualUsd =
      typeof settled.actualRawCostUsd === 'number' &&
      Number.isFinite(settled.actualRawCostUsd) &&
      settled.actualRawCostUsd >= 0
        ? settled.actualRawCostUsd
        : input.estimatedRawCostUsd;
    finalRawCostMicros = toMicros(actualUsd);
    settledCompletedAt = new Date();

    await db.transaction(async (tx) => {
      const [ledgerRow] = await tx
        .select({
          status: toolUsageLedger.status,
          billedCents: toolUsageLedger.billedCents,
          billingMode: toolUsageLedger.billingMode,
        })
        .from(toolUsageLedger)
        .where(and(eq(toolUsageLedger.usageUid, usageUid), eq(toolUsageLedger.orgId, input.orgId)))
        .for('update')
        .limit(1);

      if (!ledgerRow || ledgerRow.status !== 'reserved') {
        finalBilledCents = ledgerRow?.billedCents ?? reservedBilledCents;
        return;
      }

      let nextBilledCents = ledgerRow.billedCents;
      let includedRowRawCostMicros = finalRawCostMicros;
      let overageSplitMicros = 0;
      let overageSplitBilledCents = 0;
      if (ledgerRow.billingMode === 'included_quota' && reservedWeeklyHeadroomUsd !== null) {
        const actualRetailUsd = actualUsd > 0 ? actualUsd * markupMultiplier : 0;
        const overageRetailUsd = actualRetailUsd - reservedWeeklyHeadroomUsd;
        if (overageRetailUsd > 1e-9) {
          const overageRawUsd = overageRetailUsd / markupMultiplier;
          const overageCents = computeBilledCents(overageRawUsd, markupMultiplier);
          const extraRes = await adjustWorkspaceCreditBalanceInTx(tx, {
            orgId: input.orgId,
            deltaCents: -overageCents,
            monthKey,
            requireBalance: false,
            monthlyAdditionalLimitCents,
          });
          if (extraRes.appliedCents > 0) {
            const safeMarkup =
              Number.isFinite(markupMultiplier) && markupMultiplier > 0 ? markupMultiplier : 2.5;
            const coveredMicros = toMicros(reservedWeeklyHeadroomUsd / safeMarkup);
            const maxOverageMicros = Math.max(0, finalRawCostMicros - coveredMicros);
            const chargedEquivalentMicros = toMicros(extraRes.appliedCents / 100 / safeMarkup);
            overageSplitMicros = Math.min(maxOverageMicros, chargedEquivalentMicros);
            includedRowRawCostMicros = Math.max(0, finalRawCostMicros - overageSplitMicros);
            overageSplitBilledCents = extraRes.appliedCents;
            nextBilledCents = extraRes.appliedCents;
          }
        }
      } else if (ledgerRow.billingMode === 'credit_charged') {
        const targetBilledCents = computeBilledCents(actualUsd, markupMultiplier);
        const diff = ledgerRow.billedCents - targetBilledCents;
        if (diff > 0) {
          const refundRes = await adjustWorkspaceCreditBalanceInTx(tx, {
            orgId: input.orgId,
            deltaCents: diff,
            monthKey,
          });
          nextBilledCents = ledgerRow.billedCents - refundRes.appliedCents;
        } else if (diff < 0) {
          const extraRes = await adjustWorkspaceCreditBalanceInTx(tx, {
            orgId: input.orgId,
            deltaCents: diff,
            monthKey,
            requireBalance: false,
            monthlyAdditionalLimitCents,
          });
          nextBilledCents = ledgerRow.billedCents + extraRes.appliedCents;
        }
      }
      finalBilledCents = nextBilledCents;

      await tx
        .update(toolUsageLedger)
        .set({
          rawCostMicros: includedRowRawCostMicros,
          billedCents: overageSplitBilledCents > 0 ? 0 : finalBilledCents,
          status: 'succeeded',
          completedAt: settledCompletedAt,
        })
        .where(and(eq(toolUsageLedger.usageUid, usageUid), eq(toolUsageLedger.orgId, input.orgId)));

      if (overageSplitBilledCents > 0) {
        await tx.insert(toolUsageLedger).values({
          usageUid: `${usageUid}_ovg`,
          orgId: input.orgId,
          siteId: input.siteId ?? null,
          actorType: input.actorType,
          toolName: input.toolName,
          provider: input.provider,
          billingMode: 'credit_charged',
          cacheHit: false,
          rawCostMicros: overageSplitMicros,
          billedCents: overageSplitBilledCents,
          status: 'succeeded',
          requestMetaJson: {
            ...(input.requestMeta ?? {}),
            parent_usage_uid: usageUid,
            overage_split: true,
          },
          createdAt: now,
          completedAt: settledCompletedAt,
        });
      }
    });
  } catch (err) {
    const failedAt = new Date();
    await db
      .transaction(async (tx) => {
        const [ledgerRow] = await tx
          .select({
            status: toolUsageLedger.status,
            billedCents: toolUsageLedger.billedCents,
            billingMode: toolUsageLedger.billingMode,
          })
          .from(toolUsageLedger)
          .where(
            and(eq(toolUsageLedger.usageUid, usageUid), eq(toolUsageLedger.orgId, input.orgId)),
          )
          .for('update')
          .limit(1);
        if (!ledgerRow || ledgerRow.status !== 'reserved') return;

        let nextStatus: ToolLedgerStatus = 'failed';
        let nextBilledCents = ledgerRow.billedCents;
        if (ledgerRow.billingMode === 'credit_charged' && ledgerRow.billedCents > 0) {
          await adjustWorkspaceCreditBalanceInTx(tx, {
            orgId: input.orgId,
            deltaCents: ledgerRow.billedCents,
            monthKey,
          });
          nextStatus = 'refunded';
          nextBilledCents = 0;
        }
        await tx
          .update(toolUsageLedger)
          .set({
            status: nextStatus,
            billedCents: nextBilledCents,
            completedAt: failedAt,
          })
          .where(
            and(eq(toolUsageLedger.usageUid, usageUid), eq(toolUsageLedger.orgId, input.orgId)),
          );
      })
      .catch(() => {});
    throw err;
  }

  // 5. Cache write runs best-effort AFTER billing settlement commits so a cache error never triggers a refund.
  if (input.cacheTtlSeconds > 0) {
    const expiresAt = new Date(settledCompletedAt.getTime() + input.cacheTtlSeconds * 1000);
    await db
      .insert(toolCacheEntries)
      .values({
        orgId: input.orgId,
        cacheKey: input.cacheKey,
        toolName: input.toolName,
        payloadJson: settledData as unknown,
        expiresAt,
        createdAt: settledCompletedAt,
      })
      .onConflictDoUpdate({
        target: [toolCacheEntries.orgId, toolCacheEntries.cacheKey],
        set: {
          toolName: input.toolName,
          payloadJson: settledData as unknown,
          expiresAt,
          createdAt: settledCompletedAt,
        },
      })
      .catch(() => {});
  }

  return {
    data: settledData,
    usage: {
      usage_uid: usageUid,
      billing_mode: billingMode,
      cache_hit: false,
      raw_cost_micros: finalRawCostMicros,
      billed_cents: finalBilledCents,
    },
  };
}

export interface WorkspaceToolUsageResponse {
  days: number;
  since: string;
  summary: {
    total_calls: number;
    succeeded_calls: number;
    cache_hits: number;
    failed_calls: number;
    refunded_calls: number;
    total_raw_cost_micros: number;
    total_billed_cents: number;
    by_tool: Array<{
      tool_name: string;
      calls: number;
      cache_hits: number;
      raw_cost_micros: number;
      billed_cents: number;
    }>;
    by_billing_mode: Array<{
      billing_mode: ToolBillingMode;
      calls: number;
      raw_cost_micros: number;
      billed_cents: number;
    }>;
  };
  entries: Array<{
    usage_uid: string;
    site_id: number | null;
    site_domain: string | null;
    actor_type: ToolActorType;
    tool_name: string;
    provider: string;
    billing_mode: ToolBillingMode;
    cache_hit: boolean;
    raw_cost_micros: number;
    billed_cents: number;
    status: ToolLedgerStatus;
    created_at: string;
    completed_at: string | null;
  }>;
}

export async function readWorkspaceToolUsage(
  db: typeof systemDb,
  input: { orgId: string; days?: number; limit?: number; now?: Date },
): Promise<WorkspaceToolUsageResponse> {
  const now = input.now ?? new Date();
  const days =
    typeof input.days === 'number' && Number.isFinite(input.days)
      ? Math.max(1, Math.min(365, Math.floor(input.days)))
      : 30;
  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(1, Math.min(200, Math.floor(input.limit)))
      : 50;
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  const windowFilter = and(
    eq(toolUsageLedger.orgId, input.orgId),
    gte(toolUsageLedger.createdAt, since),
  );

  const isPrimaryCallSql = sql`coalesce((${toolUsageLedger.requestMetaJson}->>'overage_split')::boolean, false) = false`;

  const [summaryRows, byToolRows, byModeRows, entryRows] = await Promise.all([
    db
      .select({
        totalCalls: sql<number>`count(*) filter (where ${isPrimaryCallSql})::int`,
        succeededCalls: sql<number>`count(*) filter (where ${toolUsageLedger.status} = 'succeeded' and ${isPrimaryCallSql})::int`,
        cacheHits: sql<number>`count(*) filter (where ${toolUsageLedger.cacheHit} = true)::int`,
        failedCalls: sql<number>`count(*) filter (where ${toolUsageLedger.status} = 'failed')::int`,
        refundedCalls: sql<number>`count(*) filter (where ${toolUsageLedger.status} = 'refunded')::int`,
        totalRawCostMicros: sql<string>`coalesce(sum(case when ${toolUsageLedger.status} = 'succeeded' then ${toolUsageLedger.rawCostMicros} else 0 end), 0)::bigint`,
        totalBilledCents: sql<string>`coalesce(sum(case when ${toolUsageLedger.status} = 'succeeded' then ${toolUsageLedger.billedCents} else 0 end), 0)::bigint`,
      })
      .from(toolUsageLedger)
      .where(windowFilter),
    db
      .select({
        toolName: toolUsageLedger.toolName,
        calls: sql<number>`count(*) filter (where ${isPrimaryCallSql})::int`,
        cacheHits: sql<number>`count(*) filter (where ${toolUsageLedger.cacheHit} = true)::int`,
        rawCostMicros: sql<string>`coalesce(sum(case when ${toolUsageLedger.status} = 'succeeded' then ${toolUsageLedger.rawCostMicros} else 0 end), 0)::bigint`,
        billedCents: sql<string>`coalesce(sum(case when ${toolUsageLedger.status} = 'succeeded' then ${toolUsageLedger.billedCents} else 0 end), 0)::bigint`,
      })
      .from(toolUsageLedger)
      .where(windowFilter)
      .groupBy(toolUsageLedger.toolName)
      .orderBy(desc(sql`count(*)`), toolUsageLedger.toolName),
    db
      .select({
        billingMode: toolUsageLedger.billingMode,
        calls: sql<number>`count(*)::int`,
        rawCostMicros: sql<string>`coalesce(sum(case when ${toolUsageLedger.status} = 'succeeded' then ${toolUsageLedger.rawCostMicros} else 0 end), 0)::bigint`,
        billedCents: sql<string>`coalesce(sum(case when ${toolUsageLedger.status} = 'succeeded' then ${toolUsageLedger.billedCents} else 0 end), 0)::bigint`,
      })
      .from(toolUsageLedger)
      .where(windowFilter)
      .groupBy(toolUsageLedger.billingMode)
      .orderBy(desc(sql`count(*)`), toolUsageLedger.billingMode),
    db
      .select({
        usageUid: toolUsageLedger.usageUid,
        siteId: toolUsageLedger.siteId,
        siteDomain: sites.domain,
        actorType: toolUsageLedger.actorType,
        toolName: toolUsageLedger.toolName,
        provider: toolUsageLedger.provider,
        billingMode: toolUsageLedger.billingMode,
        cacheHit: toolUsageLedger.cacheHit,
        rawCostMicros: toolUsageLedger.rawCostMicros,
        billedCents: toolUsageLedger.billedCents,
        status: toolUsageLedger.status,
        createdAt: toolUsageLedger.createdAt,
        completedAt: toolUsageLedger.completedAt,
      })
      .from(toolUsageLedger)
      .leftJoin(sites, and(eq(sites.id, toolUsageLedger.siteId), eq(sites.orgId, input.orgId)))
      .where(windowFilter)
      .orderBy(desc(toolUsageLedger.createdAt), desc(toolUsageLedger.id))
      .limit(limit),
  ]);

  const totals = summaryRows[0];

  return {
    days,
    since: since.toISOString(),
    summary: {
      total_calls: Number(totals?.totalCalls ?? 0),
      succeeded_calls: Number(totals?.succeededCalls ?? 0),
      cache_hits: Number(totals?.cacheHits ?? 0),
      failed_calls: Number(totals?.failedCalls ?? 0),
      refunded_calls: Number(totals?.refundedCalls ?? 0),
      total_raw_cost_micros: Number(totals?.totalRawCostMicros ?? 0),
      total_billed_cents: Number(totals?.totalBilledCents ?? 0),
      by_tool: byToolRows.map((row) => ({
        tool_name: row.toolName,
        calls: Number(row.calls ?? 0),
        cache_hits: Number(row.cacheHits ?? 0),
        raw_cost_micros: Number(row.rawCostMicros ?? 0),
        billed_cents: Number(row.billedCents ?? 0),
      })),
      by_billing_mode: byModeRows.map((row) => ({
        billing_mode: row.billingMode,
        calls: Number(row.calls ?? 0),
        raw_cost_micros: Number(row.rawCostMicros ?? 0),
        billed_cents: Number(row.billedCents ?? 0),
      })),
    },
    entries: entryRows.map((row) => ({
      usage_uid: row.usageUid,
      site_id: row.siteId ?? null,
      site_domain: row.siteDomain ?? null,
      actor_type: row.actorType,
      tool_name: row.toolName,
      provider: row.provider,
      billing_mode: row.billingMode,
      cache_hit: row.cacheHit,
      raw_cost_micros: row.rawCostMicros,
      billed_cents: row.billedCents,
      status: row.status,
      created_at: row.createdAt.toISOString(),
      completed_at: row.completedAt ? row.completedAt.toISOString() : null,
    })),
  };
}
