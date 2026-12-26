import { readFileSync } from 'node:fs';
import { apiGet, apiPost } from '../api';
import { CliUsageError, loadRepoConfig, resolveAuth } from '../config';
import { splitList } from '../dispatch';
import { resolveSiteOrExit } from '../lib/site-resolve';
import {
  detectOutputFormat,
  formatUsdCents,
  info,
  printJson,
  printKV,
  printTable,
  type OutputFormat,
} from '../output';

export interface AuthorityBrokenTargetDto {
  url: string;
  sourceUrl: string;
  sourceDomain: string | null;
  statusCode: number | null;
}

export interface AuthoritySnapshotDto {
  weekStart: string;
  referringDomains: number;
  referringMainDomains: number | null;
  dofollowReferringDomains: number | null;
  newReferringDomains: number;
  lostReferringDomains: number;
  backlinks: number;
  brokenBacklinks: number;
  domainRating: number | null;
  ahrefsRank: number | null;
  rank: number | null;
  spamScore: number;
  topTargets?: Array<{ url: string; referringDomains: number }>;
  brokenTargets?: AuthorityBrokenTargetDto[];
  topReferringDomains?: Array<{ domain: string; backlinks: number | null; rank: number | null }>;
  fetchedAt: string;
}

export interface ToolUsageReceiptDto {
  usage_uid: string;
  billing_mode: 'byok' | 'complimentary' | 'included_quota' | 'credit_charged' | 'cache_hit';
  cache_hit: boolean;
  raw_cost_micros: number;
  billed_cents: number;
}

export interface AuthorityToolResponse {
  site: { id: number; name: string; domain: string };
  cached?: boolean;
  snapshot: AuthoritySnapshotDto | null;
  usage: ToolUsageReceiptDto | null;
}

function outputFormat(flag?: string): OutputFormat {
  return detectOutputFormat(flag === 'table' ? 'text' : flag);
}

export function formatUsageReceipt(usage: ToolUsageReceiptDto | null | undefined): string {
  if (!usage) return '';
  const costPart = usage.cache_hit ? 'cache hit ($0.00)' : formatUsdCents(usage.billed_cents);
  return `${usage.billing_mode}, ${costPart}, uid=${usage.usage_uid}`;
}

export async function snapshot(args: {
  site?: string;
  refresh?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const refresh = args.refresh === 'true';

  const result = refresh
    ? await apiPost<AuthorityToolResponse>(`/api/sites/${site.id}/tools/authority/refresh`, {
        api: auth.api,
        token: auth.token,
        body: {},
      })
    : await apiGet<AuthorityToolResponse>(`/api/sites/${site.id}/tools/authority`, {
        api: auth.api,
        token: auth.token,
      });

  if (outputFormat(args.output) === 'json') return printJson(result);

  const snap = result.snapshot;
  if (!snap) {
    info(`No authority snapshot available for ${result.site.domain}. Pass --refresh to fetch one.`);
    return;
  }

  const kvRows: [string, string][] = [
    ['site', `${result.site.domain} (#${result.site.id})`],
    ['week_start', snap.weekStart],
    ['referring_domains', String(snap.referringDomains)],
    ['dofollow_referring_domains', snap.dofollowReferringDomains != null ? String(snap.dofollowReferringDomains) : '—'],
    ['backlinks', String(snap.backlinks)],
    ['broken_backlinks', String(snap.brokenBacklinks)],
    ['domain_rating', snap.domainRating != null ? String(snap.domainRating) : '—'],
    ['ahrefs_rank', snap.ahrefsRank != null ? String(snap.ahrefsRank) : '—'],
    ['rank', snap.rank != null ? String(snap.rank) : '—'],
    ['spam_score', String(snap.spamScore)],
    ['fetched_at', snap.fetchedAt],
  ];
  if (result.usage) {
    kvRows.push(['usage', formatUsageReceipt(result.usage)]);
  }
  printKV(kvRows);

  const topDomains = snap.topReferringDomains ?? [];
  if (topDomains.length > 0) {
    info(`\nTop referring domains (${topDomains.length}):`);
    printTable(
      topDomains.map((d) => ({
        domain: d.domain,
        backlinks: d.backlinks ?? '—',
        rank: d.rank ?? '—',
      })),
      ['domain', 'backlinks', 'rank'],
    );
  }
}

export async function broken(args: {
  site?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const result = await apiGet<AuthorityToolResponse>(`/api/sites/${site.id}/tools/authority`, {
    api: auth.api,
    token: auth.token,
  });

  const brokenTargets = result.snapshot?.brokenTargets ?? [];
  if (outputFormat(args.output) === 'json') {
    return printJson({
      site: result.site,
      week_start: result.snapshot?.weekStart ?? null,
      fetched_at: result.snapshot?.fetchedAt ?? null,
      broken_targets: brokenTargets,
    });
  }

  info(
    `Verified broken backlink targets for ${result.site.domain}: ${brokenTargets.length}` +
      (result.snapshot ? ` (snapshot ${result.snapshot.weekStart})` : ''),
  );
  printTable(
    brokenTargets.map((t) => ({
      url: t.url,
      status_code: t.statusCode ?? '—',
      source_domain: t.sourceDomain ?? '—',
      source_url: t.sourceUrl,
    })),
    ['url', 'status_code', 'source_domain', 'source_url'],
  );
}

// ── Authority placements (arcolabs/arcops-server#569) ────────────────────

const PLACEMENT_KINDS = ['registry', 'article', 'directory'] as const;
const PLACEMENT_STATUSES = [
  'planned',
  'submitted',
  'needs_verification',
  'live',
  'lost',
  'rejected',
] as const;
const PLACEMENT_LS_STATUSES = ['all', ...PLACEMENT_STATUSES, 'unclaimed'] as const;
const PLACEMENT_LINK_RELS = ['dofollow', 'nofollow', 'unknown'] as const;

export type PlacementKind = (typeof PLACEMENT_KINDS)[number];
export type PlacementStatus = (typeof PLACEMENT_STATUSES)[number];
export type PlacementLsStatus = (typeof PLACEMENT_LS_STATUSES)[number];
export type PlacementLinkRel = (typeof PLACEMENT_LINK_RELS)[number];

export interface AuthorityPlacementDto {
  id: number;
  placementKey: string;
  kind: PlacementKind;
  sourceDomain: string;
  title: string;
  listingUrl: string | null;
  targetUrls?: string[];
  status: PlacementStatus;
  linkRel: PlacementLinkRel;
  directoryId?: number | null;
  utmCampaignId?: number | null;
  notes?: string | null;
  submittedAt?: string | null;
  verifiedAt?: string | null;
  referralSessions28d?: number;
  // Optional v2 fields (tolerated gracefully before/after server deploy)
  costCents?: number | null;
  badgeRequired?: boolean;
  followUpAt?: string | null;
  ownerChannel?: string | null;
  inboxThreadId?: number | null;
  lastVerifyStatus?: string | null;
  lastVerifyHttpCode?: number | null;
  consecutiveVerifyMisses?: number;
  indexedInSnapshot?: boolean | null;
  conversions28d?: number | null;
  revenueCents28d?: number | null;
}

export interface AuthorityUnclaimedChannelDto {
  kind: PlacementKind;
  sourceDomain: string;
  name: string;
  submissionUrl: string | null;
  category: string | null;
  expectedLinkRel: PlacementLinkRel;
  claimedBySiteCount?: number;
  liveOnSiteCount?: number;
}

export interface AuthorityPlacementsResponse {
  siteDomain?: string;
  placements?: AuthorityPlacementDto[];
  unclaimedChannels?: AuthorityUnclaimedChannelDto[];
  summary?: Record<string, number>;
  upsertedCount?: number;
  retiredCount?: number;
  verification?: Record<string, unknown>;
}

function resolveSiteInput(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const repoSite = loadRepoConfig()?.site;
  return repoSite !== undefined ? String(repoSite) : '';
}

function assertOneOf<T extends string>(value: string, allowed: readonly T[], flagName: string): T {
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new CliUsageError(
    `Invalid ${flagName} "${value}". Expected one of: ${allowed.join(', ')}.`,
    'invalid_flag',
    2,
  );
}

function parseNonNegativeInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Expected a non-negative integer.`,
      'invalid_flag',
      2,
    );
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new CliUsageError(
      `Invalid ${flagName} "${raw}". Expected a safe non-negative integer.`,
      'invalid_flag',
      2,
    );
  }
  return n;
}

export function parsePositiveIntList(raw: string | undefined, flagName = '--ids'): number[] {
  if (raw === undefined) return [];
  if (raw === 'true' || !raw.trim()) {
    throw new CliUsageError(
      `Invalid ${flagName} value "${raw}". Expected comma-separated positive integers.`,
      'invalid_flag',
      2,
    );
  }
  const parts = raw.split(',').map((s) => s.trim());
  const ids: number[] = [];
  for (const part of parts) {
    if (!part || !/^\d+$/.test(part)) {
      throw new CliUsageError(
        `Invalid ${flagName} entry "${part}". Expected comma-separated positive integers.`,
        'invalid_flag',
        2,
      );
    }
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new CliUsageError(
        `Invalid ${flagName} entry "${part}". Expected positive integer.`,
        'invalid_flag',
        2,
      );
    }
    ids.push(n);
  }
  return ids;
}

function printPlacementsTable(placements: AuthorityPlacementDto[]): void {
  const hasCost = placements.some((p) => p.costCents != null);
  const hasIndexed = placements.some((p) => p.indexedInSnapshot != null);
  const hasRevenue = placements.some((p) => p.revenueCents28d != null && p.revenueCents28d > 0);
  const hasVerify = placements.some((p) => p.lastVerifyStatus != null);
  const hasFollowUp = placements.some((p) => p.followUpAt != null);

  const cols = ['id', 'kind', 'domain', 'status', 'rel', 'title', 'sessions'];
  if (hasCost) cols.push('cost');
  if (hasIndexed) cols.push('indexed');
  if (hasRevenue) cols.push('rev_28d');
  if (hasVerify) cols.push('verify');
  if (hasFollowUp) cols.push('follow_up');
  cols.push('url');

  const rows = placements.map((p) => {
    const row: Record<string, unknown> = {
      id: p.id,
      kind: p.kind,
      domain: p.sourceDomain,
      status: p.status,
      rel: p.linkRel,
      title: p.title,
      sessions: p.referralSessions28d ?? 0,
      url: p.listingUrl ?? '',
    };
    if (hasCost) row.cost = p.costCents != null ? formatUsdCents(p.costCents) : '';
    if (hasIndexed) row.indexed = p.indexedInSnapshot == null ? '' : p.indexedInSnapshot ? 'yes' : 'no';
    if (hasRevenue) row.rev_28d = p.revenueCents28d != null ? formatUsdCents(p.revenueCents28d) : '';
    if (hasVerify) {
      const code = p.lastVerifyHttpCode != null ? ` (${p.lastVerifyHttpCode})` : '';
      row.verify = p.lastVerifyStatus ? `${p.lastVerifyStatus}${code}` : '';
    }
    if (hasFollowUp) row.follow_up = p.followUpAt ? p.followUpAt.slice(0, 10) : '';
    return row;
  });

  printTable(rows, cols);
}

function printUnclaimedTable(channels: AuthorityUnclaimedChannelDto[]): void {
  printTable(
    channels.map((c) => ({
      kind: c.kind,
      domain: c.sourceDomain,
      name: c.name,
      category: c.category ?? '',
      expected_rel: c.expectedLinkRel,
      submission_url: c.submissionUrl ?? '',
    })),
    ['kind', 'domain', 'name', 'category', 'expected_rel', 'submission_url'],
  );
}

export async function placementLs(args: {
  site?: string;
  status?: string;
  workspace?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const statusFilter = args.status
    ? assertOneOf(args.status.trim(), PLACEMENT_LS_STATUSES, '--status')
    : 'all';
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(resolveSiteInput(args.site), auth);
  const result = await apiGet<AuthorityPlacementsResponse>(
    `/api/sites/${site.id}/authority/placements`,
    { api: auth.api, token: auth.token },
  );

  const allPlacements = Array.isArray(result.placements) ? result.placements : [];
  const unclaimed = Array.isArray(result.unclaimedChannels) ? result.unclaimedChannels : [];

  if (statusFilter === 'unclaimed') {
    if (outputFormat(args.output) === 'json') {
      return printJson({
        ...result,
        statusFilter,
        placements: [],
        unclaimedChannels: unclaimed,
      });
    }
    info(`Unclaimed authority channels for ${result.siteDomain ?? site.domain}: ${unclaimed.length}`);
    printUnclaimedTable(unclaimed);
    return;
  }

  const filtered = statusFilter === 'all'
    ? allPlacements
    : allPlacements.filter((p) => p.status === statusFilter);

  if (outputFormat(args.output) === 'json') {
    return printJson(
      statusFilter === 'all'
        ? result
        : { ...result, statusFilter, placements: filtered },
    );
  }

  const sum = result.summary ?? {};
  const summaryParts = [
    `${filtered.length} placement${filtered.length === 1 ? '' : 's'}`,
    ...(statusFilter !== 'all' ? [`filter=${statusFilter}`] : []),
    ...(sum.live !== undefined ? [`live=${sum.live}`] : []),
    ...(sum.dofollowLive !== undefined ? [`dofollow=${sum.dofollowLive}`] : []),
    ...(sum.unclaimed !== undefined ? [`unclaimed=${sum.unclaimed}`] : []),
  ];
  info(`Authority placements for ${result.siteDomain ?? site.domain}: ${summaryParts.join(', ')}`);
  printPlacementsTable(filtered);
}

type PlacementUpsertPayloadItem = Record<string, unknown>;

function buildBatchFromFile(filePath: string): {
  placements: PlacementUpsertPayloadItem[];
  retirePlacementKeys?: string[];
  verifyLive?: boolean;
} {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (e) {
    throw new CliUsageError(
      `Could not read --file "${filePath}": ${(e as Error).message}`,
      'invalid_file',
      2,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    throw new CliUsageError(
      `Invalid JSON in --file "${filePath}": ${(e as Error).message}`,
      'invalid_file',
      2,
    );
  }
  if (Array.isArray(parsed)) {
    return { placements: parsed as PlacementUpsertPayloadItem[] };
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const placements = Array.isArray(obj.placements)
      ? (obj.placements as PlacementUpsertPayloadItem[])
      : [];
    const retire = Array.isArray(obj.retirePlacementKeys)
      ? obj.retirePlacementKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : Array.isArray(obj.retire_placement_keys)
        ? obj.retire_placement_keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        : undefined;
    const verifyLive = obj.verifyLive === true;
    return {
      placements,
      ...(retire && retire.length > 0 ? { retirePlacementKeys: retire } : {}),
      ...(verifyLive ? { verifyLive: true } : {}),
    };
  }
  throw new CliUsageError(
    `Invalid --file "${filePath}": expected a JSON array or object with "placements".`,
    'invalid_file',
    2,
  );
}

export async function placementUpsert(args: {
  site?: string;
  kind?: string;
  domain?: string;
  title?: string;
  key?: string;
  listing_url?: string;
  target_url?: string;
  status?: string;
  link_rel?: string;
  cost_cents?: string;
  badge_required?: string;
  follow_up_at?: string;
  owner_channel?: string;
  notes?: string;
  file?: string;
  verify?: string;
  workspace?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  let body: Record<string, unknown>;

  if (args.file) {
    const batch = buildBatchFromFile(args.file);
    if (batch.placements.length === 0 && !(batch.retirePlacementKeys?.length)) {
      throw new CliUsageError(
        `Batch file "${args.file}" contains no placements or retirePlacementKeys.`,
        'invalid_file',
        2,
      );
    }
    body = {
      placements: batch.placements,
      ...(batch.retirePlacementKeys ? { retirePlacementKeys: batch.retirePlacementKeys } : {}),
      ...(batch.verifyLive || args.verify === 'true' ? { verifyLive: true } : {}),
    };
  } else {
    const kindRaw = args.kind?.trim() ?? '';
    const domain = args.domain?.trim() ?? '';
    const title = args.title?.trim() ?? '';
    if (!kindRaw || !domain || !title) {
      throw new CliUsageError(
        'Pass --kind, --domain, and --title (or --file <batch.json>).',
        'missing_required_flag',
        2,
      );
    }
    const kind = assertOneOf(kindRaw, PLACEMENT_KINDS, '--kind');
    const item: PlacementUpsertPayloadItem = {
      kind,
      sourceDomain: domain,
      title,
    };
    if (args.key !== undefined && args.key.trim()) item.placementKey = args.key.trim();
    if (args.listing_url !== undefined) item.listingUrl = args.listing_url.trim() || null;
    const targetUrls = splitList(args.target_url).map((u) => u.trim()).filter(Boolean);
    if (targetUrls.length > 0) item.targetUrls = targetUrls;
    if (args.status !== undefined) {
      item.status = assertOneOf(args.status.trim(), PLACEMENT_STATUSES, '--status');
    }
    if (args.link_rel !== undefined) {
      item.linkRel = assertOneOf(args.link_rel.trim(), PLACEMENT_LINK_RELS, '--link-rel');
    }
    // Only include optional v2 fields when explicitly provided so requests stay
    // compatible with older strict server schemas before deployment.
    if (args.cost_cents !== undefined) {
      item.costCents = parseNonNegativeInt(args.cost_cents, '--cost-cents');
    }
    if (args.badge_required !== undefined) {
      item.badgeRequired = args.badge_required !== 'false';
    }
    if (args.follow_up_at !== undefined) {
      item.followUpAt = args.follow_up_at.trim() || null;
    }
    if (args.owner_channel !== undefined) {
      item.ownerChannel = args.owner_channel.trim() || null;
    }
    if (args.notes !== undefined) {
      item.notes = args.notes;
    }

    body = {
      placements: [item],
      ...(args.verify === 'true' ? { verifyLive: true } : {}),
    };
  }

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(resolveSiteInput(args.site), auth);
  const result = await apiPost<AuthorityPlacementsResponse>(
    `/api/sites/${site.id}/authority/placements`,
    { api: auth.api, token: auth.token, body },
  );

  if (outputFormat(args.output) === 'json') return printJson(result);

  const upserted = result.upsertedCount ?? 0;
  const retired = result.retiredCount ?? 0;
  const verified = (result.verification as { verifiedCount?: number } | undefined)?.verifiedCount;
  info(
    `Upserted ${upserted} placement${upserted === 1 ? '' : 's'} for ${result.siteDomain ?? site.domain}` +
      (retired > 0 ? ` (retired=${retired})` : '') +
      (verified !== undefined ? ` (verified=${verified})` : ''),
  );
  printPlacementsTable(Array.isArray(result.placements) ? result.placements : []);
}

export async function placementVerify(args: {
  site?: string;
  ids?: string;
  workspace?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const placementIds = parsePositiveIntList(args.ids, '--ids');
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(resolveSiteInput(args.site), auth);
  const body: Record<string, unknown> = { action: 'verify_live' };
  if (placementIds.length > 0) body.placementIds = placementIds;

  const result = await apiPost<AuthorityPlacementsResponse>(
    `/api/sites/${site.id}/authority/placements`,
    { api: auth.api, token: auth.token, body },
  );

  if (outputFormat(args.output) === 'json') return printJson(result);

  const v = (result.verification ?? {}) as { checkedCount?: number; verifiedCount?: number; liveCount?: number };
  info(
    `Verified placements for ${result.siteDomain ?? site.domain}` +
      (v.checkedCount !== undefined ? `: checked=${v.checkedCount}` : '') +
      (v.verifiedCount !== undefined ? `, verified=${v.verifiedCount}` : '') +
      (v.liveCount !== undefined ? `, live=${v.liveCount}` : ''),
  );
  printPlacementsTable(Array.isArray(result.placements) ? result.placements : []);
}

export async function placementRetire(args: {
  site?: string;
  key?: string;
  workspace?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const key = args.key?.trim() ?? '';
  if (!key) {
    throw new CliUsageError(
      '--key <placementKey> is required.',
      'missing_required_flag',
      2,
    );
  }
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(resolveSiteInput(args.site), auth);
  const result = await apiPost<AuthorityPlacementsResponse>(
    `/api/sites/${site.id}/authority/placements`,
    {
      api: auth.api,
      token: auth.token,
      body: { retirePlacementKeys: [key] },
    },
  );

  if (outputFormat(args.output) === 'json') return printJson(result);

  const retired = result.retiredCount ?? 0;
  info(`Retired ${retired} placement${retired === 1 ? '' : 's'} matching "${key}" for ${result.siteDomain ?? site.domain}.`);
  printPlacementsTable(Array.isArray(result.placements) ? result.placements : []);
}

export const placement = {
  ls: placementLs,
  upsert: placementUpsert,
  verify: placementVerify,
  retire: placementRetire,
};
