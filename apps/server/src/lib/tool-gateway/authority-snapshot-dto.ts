import type { BrokenTargetProbeDiagnostic } from '@/lib/dataforseo/client';

export type BrokenTargetRedirectHopDto = {
  url: string;
  statusCode: number;
  location: string | null;
};

export type BrokenTargetDiagnosticHeadersDto = {
  cfRay: string | null;
  xWaf: string | null;
  retryAfter: string | null;
  server: string | null;
};

export type BrokenTargetProbeDiagnosticDto = BrokenTargetProbeDiagnostic;

export type BrokenTargetItemDto = {
  url: string;
  sourceUrl: string;
  sourceDomain: string | null;
  statusCode: number | null;
};

export type AuthoritySnapshotDto = {
  weekStart: unknown;
  referringDomains: number;
  referringMainDomains: number | null;
  dofollowReferringDomains: number | null;
  newReferringDomains: number;
  lostReferringDomains: number;
  backlinks: number;
  brokenBacklinks: number;
  brokenTargetsVerifiedAt: string | null;
  domainRating: number | null;
  ahrefsRank: number | null;
  rank: number | null;
  spamScore: number;
  topTargets: Array<{ url: string; referringDomains: number }>;
  brokenTargets: BrokenTargetItemDto[];
  resolvedBrokenTargets: BrokenTargetItemDto[];
  brokenTargetDiagnostics: Record<string, BrokenTargetProbeDiagnosticDto>;
  topReferringDomains: Array<{
    domain: string;
    backlinks: number | null;
    rank: number | null;
  }>;
  fetchedAt: unknown;
};

function readRows(value: unknown, key: string): Array<Record<string, unknown>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const rows = (value as Record<string, unknown>)[key];
  return Array.isArray(rows)
    ? rows.filter(
        (row): row is Record<string, unknown> =>
          row !== null && typeof row === 'object' && !Array.isArray(row),
      )
    : [];
}

function numeric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readOptionalNumber(value: unknown, key: string): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function readOptionalString(value: unknown, key: string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function mapBrokenTargetItems(value: unknown, key: string): BrokenTargetItemDto[] {
  return readRows(value, key)
    .filter((item) => typeof item.url === 'string' && typeof item.sourceUrl === 'string')
    .map((item) => ({
      url: item.url as string,
      sourceUrl: item.sourceUrl as string,
      sourceDomain: typeof item.sourceDomain === 'string' ? item.sourceDomain : null,
      statusCode: typeof item.statusCode === 'number' ? item.statusCode : null,
    }));
}

export function parseBrokenTargetDiagnostics(
  raw: unknown,
): Record<string, BrokenTargetProbeDiagnosticDto> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, BrokenTargetProbeDiagnosticDto> = {};
  for (const [url, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!url || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const checkedAt = typeof record.checkedAt === 'string' ? record.checkedAt : '';
    const method = record.method === 'HEAD' || record.method === 'GET' ? record.method : 'GET';
    const rawChain = Array.isArray(record.redirectChain) ? record.redirectChain : [];
    const redirectChain: BrokenTargetRedirectHopDto[] = rawChain.flatMap((hop) => {
      if (!hop || typeof hop !== 'object' || Array.isArray(hop)) return [];
      const h = hop as Record<string, unknown>;
      if (typeof h.url !== 'string' || typeof h.statusCode !== 'number') return [];
      return [
        {
          url: h.url,
          statusCode: h.statusCode,
          location: nullableString(h.location),
        },
      ];
    });
    const rawHeaders =
      record.headers && typeof record.headers === 'object' && !Array.isArray(record.headers)
        ? (record.headers as Record<string, unknown>)
        : {};
    result[url] = {
      checkedAt,
      method,
      statusCode: typeof record.statusCode === 'number' ? record.statusCode : null,
      finalUrl: nullableString(record.finalUrl),
      redirectChain,
      headers: {
        cfRay: nullableString(rawHeaders.cfRay),
        xWaf: nullableString(rawHeaders.xWaf),
        retryAfter: nullableString(rawHeaders.retryAfter),
        server: nullableString(rawHeaders.server),
      },
      error: nullableString(record.error),
    };
  }
  return result;
}

export function mapAuthoritySnapshotRow(row: any): AuthoritySnapshotDto {
  const brokenTargetDiagnostics = parseBrokenTargetDiagnostics(
    row.summary?.brokenTargetDiagnostics,
  );
  return {
    weekStart: row.weekStart,
    referringDomains: row.referringDomains ?? 0,
    referringMainDomains: row.referringMainDomains ?? null,
    dofollowReferringDomains: row.dofollowReferringDomains ?? null,
    newReferringDomains: row.newReferringDomains ?? 0,
    lostReferringDomains: row.lostReferringDomains ?? 0,
    backlinks: row.backlinks ?? 0,
    brokenBacklinks: row.brokenBacklinks ?? 0,
    brokenTargetsVerifiedAt: readOptionalString(row.summary, 'brokenTargetsVerifiedAt'),
    domainRating: readOptionalNumber(row.summary, 'domainRating'),
    ahrefsRank: readOptionalNumber(row.summary, 'ahrefsRank'),
    rank: row.rank ?? null,
    spamScore: row.spamScore ?? 0,
    topTargets: readRows({ topTargets: row.topTargets }, 'topTargets')
      .filter((item) => typeof item.url === 'string')
      .map((item) => ({
        url: item.url as string,
        referringDomains: numeric(item.referringDomains),
      })),
    brokenTargets: mapBrokenTargetItems(row.summary, 'brokenTargets'),
    resolvedBrokenTargets: mapBrokenTargetItems(row.summary, 'resolvedBrokenTargets'),
    brokenTargetDiagnostics,
    topReferringDomains: readRows(row.summary, 'topReferringDomains')
      .filter((item) => typeof item.domain === 'string')
      .map((item) => ({
        domain: item.domain as string,
        backlinks: typeof item.backlinks === 'number' ? item.backlinks : null,
        rank: typeof item.rank === 'number' ? item.rank : null,
      })),
    fetchedAt: row.fetchedAt,
  };
}
