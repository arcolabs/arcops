import type { BrokenTargetItem, BrokenTargetProbeDiagnostic } from './authority-query';

export type BrokenTargetCategory = '404' | '403' | '401' | 'other' | 'resolved';
export type BrokenTargetFilter = 'all' | BrokenTargetCategory;

export type BrokenTargetDomainCount = {
  domain: string;
  count: number;
};

export type BrokenTargetGroup = {
  url: string;
  state: 'active' | 'resolved';
  category: BrokenTargetCategory;
  statusCode: number | null;
  sourceCount: number;
  sourceUrls: string[];
  sourceDomains: BrokenTargetDomainCount[];
  diagnostic: BrokenTargetProbeDiagnostic | null;
};

function domainFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return rawUrl;
  }
}

export function classifyBrokenTargetCategory(
  state: 'active' | 'resolved',
  statusCode: number | null,
): BrokenTargetCategory {
  if (state === 'resolved') return 'resolved';
  if (statusCode === 404 || statusCode === 410) return '404';
  if (statusCode === 403 || statusCode === 429) return '403';
  if (statusCode === 401) return '401';
  return 'other';
}

function buildGroupList(
  rows: readonly BrokenTargetItem[],
  state: 'active' | 'resolved',
  diagnosticsByUrl: Record<string, BrokenTargetProbeDiagnostic>,
): BrokenTargetGroup[] {
  const byUrl = new Map<
    string,
    {
      sourceUrls: Set<string>;
      domainCounts: Map<string, number>;
      fallbackStatus: number | null;
    }
  >();

  for (const row of rows) {
    let bucket = byUrl.get(row.url);
    if (!bucket) {
      bucket = {
        sourceUrls: new Set<string>(),
        domainCounts: new Map<string, number>(),
        fallbackStatus: row.statusCode ?? null,
      };
      byUrl.set(row.url, bucket);
    }
    if (!bucket.sourceUrls.has(row.sourceUrl)) {
      bucket.sourceUrls.add(row.sourceUrl);
      const dom = row.sourceDomain?.trim() || domainFromUrl(row.sourceUrl);
      bucket.domainCounts.set(dom, (bucket.domainCounts.get(dom) ?? 0) + 1);
    }
    if (bucket.fallbackStatus === null && row.statusCode != null) {
      bucket.fallbackStatus = row.statusCode;
    }
  }

  return [...byUrl.entries()]
    .map(([url, bucket]): BrokenTargetGroup => {
      const diagnostic = diagnosticsByUrl[url] ?? null;
      const statusCode =
        state === 'resolved'
          ? (diagnostic?.statusCode ?? null)
          : (diagnostic?.statusCode ?? bucket.fallbackStatus);
      const sourceUrls = [...bucket.sourceUrls];
      const sourceDomains = [...bucket.domainCounts.entries()]
        .map(([domain, count]) => ({ domain, count }))
        .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
      return {
        url,
        state,
        category: classifyBrokenTargetCategory(state, statusCode),
        statusCode,
        sourceCount: sourceUrls.length,
        sourceUrls,
        sourceDomains,
        diagnostic,
      };
    })
    .sort((a, b) => b.sourceCount - a.sourceCount || a.url.localeCompare(b.url));
}

/**
 * Groups broken and resolved backlink targets by destination URL while preserving
 * duplicate referring link counts and per-URL live probe diagnostics.
 */
export function groupBrokenTargets(
  activeRows: readonly BrokenTargetItem[],
  resolvedRows: readonly BrokenTargetItem[] = [],
  diagnosticsByUrl: Record<string, BrokenTargetProbeDiagnostic> = {},
): BrokenTargetGroup[] {
  const activeGroups = buildGroupList(activeRows, 'active', diagnosticsByUrl);
  const activeUrls = new Set(activeGroups.map((group) => group.url));
  const filteredResolvedRows = resolvedRows.filter((row) => !activeUrls.has(row.url));
  const resolvedGroups = buildGroupList(filteredResolvedRows, 'resolved', diagnosticsByUrl);
  return [...activeGroups, ...resolvedGroups];
}

export function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Not yet checked';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'Not yet checked';
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' UTC');
}

export function formatRedirectChainSummary(
  diagnostic: BrokenTargetProbeDiagnostic | null | undefined,
): string {
  if (!diagnostic) return '';
  if (diagnostic.redirectChain.length === 0) {
    if (diagnostic.finalUrl && diagnostic.statusCode != null) {
      return `${diagnostic.finalUrl} (${diagnostic.statusCode})`;
    }
    return '';
  }
  const hopParts = diagnostic.redirectChain.map((hop) =>
    hop.location ? `${hop.statusCode} -> ${hop.location}` : `${hop.statusCode} (${hop.url})`,
  );
  if (diagnostic.statusCode != null) {
    hopParts.push(`HTTP ${diagnostic.statusCode}`);
  }
  return hopParts.join(' -> ');
}

export function formatBrokenTargetStatusLabel(group: BrokenTargetGroup): string {
  if (group.state === 'resolved') {
    if (group.statusCode == null) return 'Resolved';
    const redirected = (group.diagnostic?.redirectChain.length ?? 0) > 0;
    return redirected
      ? `Redirected · HTTP ${group.statusCode}`
      : `Resolved · HTTP ${group.statusCode}`;
  }
  if (group.statusCode === 403 && group.diagnostic?.headers.xWaf) {
    return `HTTP 403 · ${group.diagnostic.headers.xWaf}`;
  }
  if (group.statusCode != null) {
    return `HTTP ${group.statusCode}`;
  }
  if (group.diagnostic?.error) {
    return `Probe error`;
  }
  return 'Broken';
}

export function formatBrokenTargetDiagnosticsText(group: BrokenTargetGroup): string {
  const diag = group.diagnostic;
  const chainText = formatRedirectChainSummary(diag) || 'None';
  const headers = diag?.headers;
  const domainList = group.sourceDomains.map((d) => `${d.domain} (${d.count})`).join(', ');
  const lines = [
    `Target URL: ${group.url}`,
    `Status: ${formatBrokenTargetStatusLabel(group)}`,
    `State: ${group.state === 'resolved' ? 'Resolved' : 'Needs attention'}`,
    `Checked at (UTC): ${formatUtcTimestamp(diag?.checkedAt)}`,
    `Request method: ${diag?.method ?? 'Unknown'}`,
    `Final URL: ${diag?.finalUrl ?? 'N/A'}`,
    `Redirect chain: ${chainText}`,
    `CF-Ray: ${headers?.cfRay ?? 'None'}`,
    `X-WAF: ${headers?.xWaf ?? 'None'}`,
    `Retry-After: ${headers?.retryAfter ?? 'None'}`,
    `Server: ${headers?.server ?? 'None'}`,
    `Error: ${diag?.error ?? 'None'}`,
    `Referring links (${group.sourceCount}): ${domainList || 'Unknown'}`,
    ...group.sourceUrls.map((sourceUrl) => `Source URL: ${sourceUrl}`),
  ];
  return lines.join('\n');
}

function sanitizeCsvCell(raw: string | number | null | undefined): string {
  const str = raw == null ? '' : String(raw);
  const formulaSafe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(formulaSafe)) {
    return `"${formulaSafe.replace(/"/g, '""')}"`;
  }
  return formulaSafe;
}

export function buildBrokenTargetsCsv(groups: readonly BrokenTargetGroup[]): string {
  const header = [
    'state',
    'category',
    'target_url',
    'http_status',
    'checked_at_utc',
    'method',
    'final_url',
    'redirect_chain',
    'cf_ray',
    'x_waf',
    'retry_after',
    'server',
    'referring_links',
    'referring_domains',
    'source_urls',
    'error',
  ];

  const rows = groups.map((group) => {
    const diag = group.diagnostic;
    return [
      group.state,
      group.category,
      group.url,
      group.statusCode != null ? String(group.statusCode) : '',
      diag?.checkedAt ? formatUtcTimestamp(diag.checkedAt) : '',
      diag?.method ?? '',
      diag?.finalUrl ?? '',
      formatRedirectChainSummary(diag),
      diag?.headers.cfRay ?? '',
      diag?.headers.xWaf ?? '',
      diag?.headers.retryAfter ?? '',
      diag?.headers.server ?? '',
      String(group.sourceCount),
      group.sourceDomains.map((d) => `${d.domain} (${d.count})`).join('; '),
      group.sourceUrls.join(' | '),
      diag?.error ?? '',
    ]
      .map((cell) => sanitizeCsvCell(cell))
      .join(',');
  });

  return [header.join(','), ...rows].join('\r\n');
}
