import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { opsIssues, siteProfiles, sites } from '@/db/schema';
import type { DBOrTx } from '@/db/types';
import {
  computeVerifyAfter7d,
  toOpsIssueDto,
  upsertDetectedOpsIssue,
  validatePrUrl,
  verifyOpsIssueNow,
  type OpsIssueClaimedByType,
  type OpsIssueDto,
  type OpsIssueKind,
  type OpsIssueRow,
  type OpsIssueSeverity,
  type OpsIssueStatus,
  type OpsIssueVerificationMode,
  type OpsIssueVerificationResult,
} from '@/lib/ops-issues';
import { TenantError, type TenantScope } from './internal';

export type OpsIssueFilterStatus =
  | 'attention'
  | 'open'
  | 'in_progress'
  | 'verifying'
  | 'resolved'
  | 'dismissed'
  | 'active'
  | 'all';

export type OpsIssueCounts = {
  attention: number;
  in_progress: number;
  verifying: number;
  resolved: number;
};

type SiteMeta = { id: number; name: string; domain: string; logoUrl: string | null };

function parseIssueLocator(raw: string | number): { id?: number; issueUid?: string } | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? { id: raw } : null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    return Number.isSafeInteger(id) && id > 0 ? { id } : null;
  }
  if (/^iss_[A-Za-z0-9-]+$/.test(trimmed)) {
    return { issueUid: trimmed };
  }
  return null;
}

async function fetchIssueForOrg(
  ctx: TenantScope,
  issueIdOrUid: string | number,
): Promise<{ row: OpsIssueRow; site: SiteMeta }> {
  const locator = parseIssueLocator(issueIdOrUid);
  if (!locator) {
    throw new TenantError(404, 'ops_issue_not_found', 'Ops issue not found.');
  }

  const [found] = await ctx.db
    .select({
      issue: opsIssues,
      siteName: sites.name,
      siteDomain: sites.domain,
      siteLogoUrl: siteProfiles.logoUrl,
    })
    .from(opsIssues)
    .innerJoin(sites, and(eq(sites.id, opsIssues.siteId), eq(sites.orgId, ctx.orgId)))
    .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
    .where(
      and(
        eq(opsIssues.orgId, ctx.orgId),
        locator.id != null
          ? eq(opsIssues.id, locator.id)
          : eq(opsIssues.issueUid, locator.issueUid!),
      ),
    )
    .limit(1);

  if (!found) {
    throw new TenantError(404, 'ops_issue_not_found', 'Ops issue not found.');
  }

  return {
    row: found.issue,
    site: {
      id: found.issue.siteId,
      name: found.siteName,
      domain: found.siteDomain,
      logoUrl: found.siteLogoUrl ?? null,
    },
  };
}

export async function resolveSiteInOrgByIdOrDomain(
  ctx: TenantScope,
  siteInput: number | string,
): Promise<SiteMeta> {
  if (typeof siteInput === 'number' || /^\d+$/.test(String(siteInput).trim())) {
    const siteId = Number(siteInput);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      throw new TenantError(404, 'not_found', 'Site not found.');
    }
    const [row] = await ctx.db
      .select({
        id: sites.id,
        name: sites.name,
        domain: sites.domain,
        logoUrl: siteProfiles.logoUrl,
      })
      .from(sites)
      .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
      .where(and(eq(sites.orgId, ctx.orgId), eq(sites.id, siteId)))
      .limit(1);
    if (!row) {
      throw new TenantError(404, 'not_found', 'Site not found.');
    }
    return { id: row.id, name: row.name, domain: row.domain, logoUrl: row.logoUrl ?? null };
  }

  const normalizedDomain = String(siteInput)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!normalizedDomain) {
    throw new TenantError(404, 'not_found', 'Site not found.');
  }

  const [row] = await ctx.db
    .select({
      id: sites.id,
      name: sites.name,
      domain: sites.domain,
      logoUrl: siteProfiles.logoUrl,
    })
    .from(sites)
    .leftJoin(siteProfiles, eq(siteProfiles.siteId, sites.id))
    .where(and(eq(sites.orgId, ctx.orgId), sql`lower(${sites.domain}) = ${normalizedDomain}`))
    .limit(1);

  if (!row) {
    throw new TenantError(404, 'not_found', 'Site not found.');
  }
  return { id: row.id, name: row.name, domain: row.domain, logoUrl: row.logoUrl ?? null };
}

export async function listOpsIssues(
  ctx: TenantScope,
  opts: {
    status?: OpsIssueFilterStatus;
    siteId?: number;
    kind?: OpsIssueKind;
    severity?: OpsIssueSeverity;
    limit?: number;
    now?: Date;
  } = {},
): Promise<{ issues: OpsIssueDto[]; counts: OpsIssueCounts }> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50)));
  const statusFilter: OpsIssueFilterStatus = opts.status ?? 'attention';

  if (opts.siteId != null) {
    await ctx.assertSiteInOrg(opts.siteId);
  }

  const siteClause = opts.siteId != null ? sql`AND oi.site_id = ${opts.siteId}` : sql``;
  const kindClause = opts.kind ? sql`AND oi.kind = ${opts.kind}` : sql``;
  const severityClause = opts.severity ? sql`AND oi.severity = ${opts.severity}` : sql``;

  let statusClause = sql``;
  switch (statusFilter) {
    case 'attention':
      statusClause = sql`AND oi.status = 'open' AND (oi.snoozed_until IS NULL OR oi.snoozed_until <= ${nowIso}::timestamptz)`;
      break;
    case 'open':
    case 'in_progress':
    case 'verifying':
    case 'resolved':
    case 'dismissed':
      statusClause = sql`AND oi.status = ${statusFilter}`;
      break;
    case 'active':
      statusClause = sql`AND oi.status IN ('open', 'in_progress', 'verifying')`;
      break;
    case 'all':
      statusClause = sql``;
      break;
  }

  const [issueRows, countRows] = await Promise.all([
    ctx.exec<{
      id: number;
      issue_uid: string;
      org_id: string;
      site_id: number;
      site_name: string;
      site_domain: string;
      site_logo_url: string | null;
      kind: OpsIssueKind;
      severity: OpsIssueSeverity;
      status: OpsIssueStatus;
      fingerprint: string;
      title: string;
      summary: string;
      evidence_json: Record<string, unknown>;
      verification_mode: OpsIssueVerificationMode;
      verification_result_json: Record<string, unknown> | null;
      claimed_by_type: OpsIssueClaimedByType | null;
      claimed_by_label: string | null;
      claimed_at: Date | string | null;
      pr_url: string | null;
      resolution_note: string | null;
      verifying_since: Date | string | null;
      verify_after: Date | string | null;
      snoozed_until: Date | string | null;
      first_seen_at: Date | string;
      last_seen_at: Date | string;
      resolved_at: Date | string | null;
      created_at: Date | string;
      updated_at: Date | string;
    }>(sql`
      SELECT
        oi.id,
        oi.issue_uid,
        oi.org_id,
        oi.site_id,
        s.name AS site_name,
        s.domain AS site_domain,
        sp.logo_url AS site_logo_url,
        oi.kind,
        oi.severity,
        oi.status,
        oi.fingerprint,
        oi.title,
        oi.summary,
        oi.evidence_json,
        oi.verification_mode,
        oi.verification_result_json,
        oi.claimed_by_type,
        oi.claimed_by_label,
        oi.claimed_at,
        oi.pr_url,
        oi.resolution_note,
        oi.verifying_since,
        oi.verify_after,
        oi.snoozed_until,
        oi.first_seen_at,
        oi.last_seen_at,
        oi.resolved_at,
        oi.created_at,
        oi.updated_at
      FROM ops_issues oi
      INNER JOIN sites s ON s.id = oi.site_id AND s.org_id = ${ctx.orgId}
      LEFT JOIN site_profiles sp ON sp.site_id = s.id
      WHERE oi.org_id = ${ctx.orgId}
        ${siteClause}
        ${kindClause}
        ${severityClause}
        ${statusClause}
      ORDER BY
        CASE oi.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END ASC,
        oi.last_seen_at DESC,
        oi.id DESC
      LIMIT ${limit}
    `),
    ctx.exec<{
      attention: number | string;
      in_progress: number | string;
      verifying: number | string;
      resolved: number | string;
    }>(sql`
      SELECT
        COUNT(*) FILTER (
          WHERE oi.status = 'open'
            AND (oi.snoozed_until IS NULL OR oi.snoozed_until <= ${nowIso}::timestamptz)
        )::int AS attention,
        COUNT(*) FILTER (WHERE oi.status = 'in_progress')::int AS in_progress,
        COUNT(*) FILTER (WHERE oi.status = 'verifying')::int AS verifying,
        COUNT(*) FILTER (WHERE oi.status = 'resolved')::int AS resolved
      FROM ops_issues oi
      INNER JOIN sites s ON s.id = oi.site_id AND s.org_id = ${ctx.orgId}
      WHERE oi.org_id = ${ctx.orgId}
        ${siteClause}
    `),
  ]);

  const c = countRows[0];
  const counts: OpsIssueCounts = {
    attention: Number(c?.attention ?? 0),
    in_progress: Number(c?.in_progress ?? 0),
    verifying: Number(c?.verifying ?? 0),
    resolved: Number(c?.resolved ?? 0),
  };

  const toDate = (v: Date | string | null): Date | null =>
    v == null ? null : v instanceof Date ? v : new Date(v);

  const issues = issueRows.map((r) =>
    toOpsIssueDto(
      {
        id: Number(r.id),
        issueUid: r.issue_uid,
        orgId: r.org_id,
        siteId: Number(r.site_id),
        kind: r.kind,
        severity: r.severity,
        status: r.status,
        fingerprint: r.fingerprint,
        title: r.title,
        summary: r.summary,
        evidenceJson: (r.evidence_json ?? {}) as Record<string, unknown>,
        verificationMode: r.verification_mode,
        verificationResultJson:
          (r.verification_result_json as Record<string, unknown> | null) ?? null,
        claimedByType: r.claimed_by_type ?? null,
        claimedByLabel: r.claimed_by_label ?? null,
        claimedAt: toDate(r.claimed_at),
        prUrl: r.pr_url ?? null,
        resolutionNote: r.resolution_note ?? null,
        verifyingSince: toDate(r.verifying_since),
        verifyAfter: toDate(r.verify_after),
        snoozedUntil: toDate(r.snoozed_until),
        firstSeenAt: toDate(r.first_seen_at) ?? now,
        lastSeenAt: toDate(r.last_seen_at) ?? now,
        resolvedAt: toDate(r.resolved_at),
        createdAt: toDate(r.created_at) ?? now,
        updatedAt: toDate(r.updated_at) ?? now,
      },
      {
        name: r.site_name,
        domain: r.site_domain,
        logoUrl: r.site_logo_url ?? null,
      },
    ),
  );

  return { issues, counts };
}

export async function createOpsIssue(
  ctx: TenantScope,
  input: {
    siteId: number;
    kind: OpsIssueKind;
    severity: OpsIssueSeverity;
    fingerprint?: string;
    title: string;
    summary: string;
    evidenceJson?: Record<string, unknown>;
    verificationMode?: OpsIssueVerificationMode;
    now?: Date;
  },
): Promise<{ issue: OpsIssueDto; created: boolean }> {
  await ctx.assertSiteInOrg(input.siteId);
  const site = await resolveSiteInOrgByIdOrDomain(ctx, input.siteId);
  const fingerprint =
    input.fingerprint?.trim() || `${input.kind}:${randomUUID().replaceAll('-', '').slice(0, 12)}`;

  const res = await upsertDetectedOpsIssue(
    {
      orgId: ctx.orgId,
      siteId: site.id,
      kind: input.kind,
      severity: input.severity,
      fingerprint,
      title: input.title,
      summary: input.summary,
      evidenceJson: input.evidenceJson ?? {},
      verificationMode: input.verificationMode ?? 'manual',
      now: input.now,
    },
    ctx.db,
  );

  return {
    issue: toOpsIssueDto(res.issue, site),
    created: res.action === 'created',
  };
}

export async function getOpsIssue(
  ctx: TenantScope,
  issueIdOrUid: string | number,
): Promise<OpsIssueDto> {
  const { row, site } = await fetchIssueForOrg(ctx, issueIdOrUid);
  return toOpsIssueDto(row, site);
}

export async function claimOpsIssue(
  ctx: TenantScope,
  issueIdOrUid: string | number,
  input: {
    claimedByType: OpsIssueClaimedByType;
    claimedByLabel?: string | null;
    now?: Date;
  },
): Promise<OpsIssueDto> {
  const now = input.now ?? new Date();
  const { row, site } = await fetchIssueForOrg(ctx, issueIdOrUid);

  if (row.status === 'in_progress') {
    return toOpsIssueDto(row, site);
  }
  if (row.status !== 'open') {
    throw new TenantError(
      409,
      'ops_issue_not_claimable',
      `Cannot claim issue in status "${row.status}".`,
    );
  }

  const label = input.claimedByLabel?.trim() || null;
  const [updated] = await ctx.db
    .update(opsIssues)
    .set({
      status: 'in_progress',
      claimedByType: input.claimedByType,
      claimedByLabel: label,
      claimedAt: now,
      snoozedUntil: null,
      updatedAt: now,
    })
    .where(
      and(eq(opsIssues.id, row.id), eq(opsIssues.orgId, ctx.orgId), eq(opsIssues.status, 'open')),
    )
    .returning();

  if (!updated) {
    const { row: latest, site: latestSite } = await fetchIssueForOrg(ctx, row.id);
    if (latest.status === 'in_progress' && latest.claimedByLabel === label) {
      return toOpsIssueDto(latest, latestSite);
    }
    throw new TenantError(
      409,
      'ops_issue_already_claimed',
      `Issue #${row.id} is already in status "${latest.status}".`,
    );
  }

  return toOpsIssueDto(updated, site);
}

export async function applyOpsIssueSubmission(
  db: DBOrTx,
  orgId: string,
  row: OpsIssueRow,
  site: { name: string; domain: string; logoUrl?: string | null },
  input: {
    prUrl?: string | null;
    resolutionNote?: string | null;
    runVerify?: boolean;
    precomputedVerification?: OpsIssueVerificationResult | null;
    markResolved?: boolean;
    claimedByType?: OpsIssueClaimedByType;
    claimedByLabel?: string | null;
    now?: Date;
  },
): Promise<{ issue: OpsIssueDto; verification_result: OpsIssueVerificationResult | null }> {
  const now = input.now ?? new Date();

  if (row.status === 'dismissed') {
    throw new TenantError(409, 'ops_issue_dismissed', 'Cannot submit a dismissed issue.');
  }

  let validatedPrUrl = row.prUrl ?? null;
  if (input.prUrl !== undefined) {
    if (input.prUrl === null || input.prUrl.trim() === '') {
      validatedPrUrl = null;
    } else {
      const checked = validatePrUrl(input.prUrl);
      if (!checked.ok) {
        throw new TenantError(422, 'invalid_pr_url', checked.error);
      }
      validatedPrUrl = checked.value;
    }
  }

  const note =
    input.resolutionNote !== undefined ? input.resolutionNote?.trim() || null : row.resolutionNote;
  const claimedByType = row.claimedByType ?? input.claimedByType ?? null;
  const claimedByLabel = row.claimedByLabel ?? input.claimedByLabel?.trim() ?? null;
  const claimedAt = row.claimedAt ?? (claimedByType ? now : null);

  let nextStatus: OpsIssueStatus = row.status;
  let verifyingSince: Date | null = row.verifyingSince ?? null;
  let verifyAfter: Date | null = row.verifyAfter ?? null;
  let resolvedAt: Date | null = row.resolvedAt ?? null;
  let verificationResult: OpsIssueVerificationResult | null = null;
  let verificationResultJson = row.verificationResultJson ?? null;

  if (
    input.markResolved === true &&
    (row.verificationMode === 'manual' || row.status === 'verifying')
  ) {
    nextStatus = 'resolved';
    resolvedAt = now;
    if (!verificationResultJson) {
      verificationResult = {
        passed: true,
        checked_at: now.toISOString(),
        detail: note || 'Marked resolved.',
      };
      verificationResultJson = verificationResult as unknown as Record<string, unknown>;
    }
  } else if (input.precomputedVerification) {
    verificationResult = input.precomputedVerification;
    verificationResultJson = verificationResult as unknown as Record<string, unknown>;
    if (verificationResult.passed === true) {
      nextStatus = 'resolved';
      resolvedAt = now;
    } else if (verificationResult.passed === false) {
      nextStatus = 'open';
      verifyingSince = null;
      verifyAfter = null;
      resolvedAt = null;
    } else {
      nextStatus = 'verifying';
      verifyingSince = now;
    }
  } else if (row.verificationMode === 'instant_probe' && input.runVerify !== false) {
    verificationResult = await verifyOpsIssueNow(row, {
      db,
      siteDomain: site.domain,
      now,
    });
    verificationResultJson = verificationResult as unknown as Record<string, unknown>;
    if (verificationResult.passed === true) {
      nextStatus = 'resolved';
      resolvedAt = now;
    } else if (verificationResult.passed === false) {
      nextStatus = 'open';
      verifyingSince = null;
      verifyAfter = null;
      resolvedAt = null;
    } else {
      nextStatus = 'verifying';
      verifyingSince = now;
    }
  } else if (row.verificationMode === 'metric_window_7d') {
    nextStatus = 'verifying';
    verifyingSince = now;
    verifyAfter = computeVerifyAfter7d(now);
    resolvedAt = null;
  } else {
    nextStatus = 'verifying';
    verifyingSince = now;
    verifyAfter = null;
    resolvedAt = null;
  }

  const [updated] = await db
    .update(opsIssues)
    .set({
      status: nextStatus,
      prUrl: validatedPrUrl,
      resolutionNote: note,
      claimedByType,
      claimedByLabel,
      claimedAt,
      verifyingSince,
      verifyAfter,
      resolvedAt,
      verificationResultJson,
      snoozedUntil: null,
      updatedAt: now,
    })
    .where(and(eq(opsIssues.id, row.id), eq(opsIssues.orgId, orgId)))
    .returning();

  return {
    issue: toOpsIssueDto(updated ?? row, site),
    verification_result: verificationResult,
  };
}

export async function submitOpsIssue(
  ctx: TenantScope,
  issueIdOrUid: string | number,
  input: {
    prUrl?: string | null;
    resolutionNote?: string | null;
    runVerify?: boolean;
    precomputedVerification?: OpsIssueVerificationResult | null;
    markResolved?: boolean;
    claimedByType?: OpsIssueClaimedByType;
    claimedByLabel?: string | null;
    now?: Date;
  },
): Promise<{ issue: OpsIssueDto; verification_result: OpsIssueVerificationResult | null }> {
  const { row, site } = await fetchIssueForOrg(ctx, issueIdOrUid);
  return applyOpsIssueSubmission(ctx.db, ctx.orgId, row, site, input);
}

export async function verifyOpsIssue(
  ctx: TenantScope,
  issueIdOrUid: string | number,
  opts: { now?: Date } = {},
): Promise<{
  passed: boolean | null;
  issue: OpsIssueDto;
  verification_result: OpsIssueVerificationResult;
}> {
  const now = opts.now ?? new Date();
  const { row, site } = await fetchIssueForOrg(ctx, issueIdOrUid);

  const verificationResult = await verifyOpsIssueNow(row, {
    db: ctx.db,
    siteDomain: site.domain,
    now,
  });

  let nextStatus: OpsIssueStatus = row.status;
  let verifyingSince = row.verifyingSince ?? null;
  let verifyAfter = row.verifyAfter ?? null;
  let resolvedAt = row.resolvedAt ?? null;

  if (verificationResult.passed === true) {
    nextStatus = 'resolved';
    resolvedAt = now;
  } else if (verificationResult.passed === false) {
    nextStatus = 'open';
    verifyingSince = null;
    verifyAfter = null;
    resolvedAt = null;
  }

  const [updated] = await ctx.db
    .update(opsIssues)
    .set({
      status: nextStatus,
      verifyingSince,
      verifyAfter,
      resolvedAt,
      verificationResultJson: verificationResult as unknown as Record<string, unknown>,
      updatedAt: now,
    })
    .where(and(eq(opsIssues.id, row.id), eq(opsIssues.orgId, ctx.orgId)))
    .returning();

  return {
    passed: verificationResult.passed,
    issue: toOpsIssueDto(updated ?? row, site),
    verification_result: verificationResult,
  };
}

export async function dismissOpsIssue(
  ctx: TenantScope,
  issueIdOrUid: string | number,
  input: {
    reason?: string | null;
    snoozeHours?: number;
    now?: Date;
  },
): Promise<OpsIssueDto> {
  const now = input.now ?? new Date();
  const { row, site } = await fetchIssueForOrg(ctx, issueIdOrUid);
  const reason = input.reason !== undefined ? input.reason?.trim() || null : row.resolutionNote;

  if (input.snoozeHours !== undefined) {
    if (!Number.isFinite(input.snoozeHours) || input.snoozeHours < 1 || input.snoozeHours > 720) {
      throw new TenantError(422, 'invalid_snooze_hours', 'snooze_hours must be between 1 and 720.');
    }
    const snoozedUntil = new Date(now.getTime() + input.snoozeHours * 60 * 60 * 1000);
    const [updated] = await ctx.db
      .update(opsIssues)
      .set({
        status: row.status === 'dismissed' ? 'open' : row.status,
        snoozedUntil,
        resolutionNote: reason,
        updatedAt: now,
      })
      .where(and(eq(opsIssues.id, row.id), eq(opsIssues.orgId, ctx.orgId)))
      .returning();

    return toOpsIssueDto(updated ?? row, site);
  }

  const [updated] = await ctx.db
    .update(opsIssues)
    .set({
      status: 'dismissed',
      resolutionNote: reason,
      resolvedAt: now,
      snoozedUntil: null,
      updatedAt: now,
    })
    .where(and(eq(opsIssues.id, row.id), eq(opsIssues.orgId, ctx.orgId)))
    .returning();

  return toOpsIssueDto(updated ?? row, site);
}
