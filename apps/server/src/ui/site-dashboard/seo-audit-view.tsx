import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowsClockwiseIcon as FiRefreshCw } from '@phosphor-icons/react';

import type {
  SeoAuditDemandGap,
  SeoAuditFinding,
  SeoAuditRankedKeyword,
  SeoAuditTechnical,
  SiteSeoAuditSnapshot,
} from '@/lib/db/site-seo-audit';
import {
  DashboardError,
  DashboardLoading,
  DashboardMetric,
  DashboardPanel,
  DashboardStateNotice,
  PeriodBadge,
} from '@/ui/dashboard';
import { formatCount, formatRelative } from '@/ui/format';
import { apiFetch } from '@/ui/query-request';
import { SplitPanel } from './shared';

export type {
  SeoAuditDemandGap,
  SeoAuditFinding,
  SeoAuditRankedKeyword,
  SeoAuditTechnical,
  SiteSeoAuditSnapshot,
};

export type SeoAuditPayload = {
  snapshot: SiteSeoAuditSnapshot | null;
};

export function siteSeoAuditQueryKey(workspaceId: string, siteId: number) {
  return ['workspace', workspaceId, 'site', siteId, 'seo-audit'] as const;
}

function compactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = `${parsed.pathname}${parsed.search}`;
    return path === '/' ? parsed.hostname : `${parsed.hostname}${path}`;
  } catch {
    return rawUrl;
  }
}

function safeExternalHref(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function formatSeverityLabel(severity: SeoAuditFinding['severity']): string {
  if (severity === 'critical') return 'Critical';
  if (severity === 'warning') return 'Warning';
  return 'Opportunity';
}

function formatCpc(cpc: number | null): string {
  return cpc != null && Number.isFinite(cpc) ? `$${cpc.toFixed(2)}` : 'n/a';
}

function barWidthStyle(value: number, max: number): CSSProperties {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return { '--ranked-width': `${pct}%` } as CSSProperties;
}

export function SeoAuditView({
  workspaceId,
  siteId,
  readOnly = false,
}: {
  workspaceId: string;
  siteId: number;
  readOnly?: boolean;
}) {
  const queryClient = useQueryClient();
  const queryKey = siteSeoAuditQueryKey(workspaceId, siteId);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [copyFailedUrl, setCopyFailedUrl] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyUrl = async (url: string) => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        throw new Error('clipboard_unavailable');
      }
      await navigator.clipboard.writeText(url);
      setCopyFailedUrl(null);
      setCopiedUrl(url);
    } catch {
      setCopiedUrl(null);
      setCopyFailedUrl(url);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopiedUrl(null);
      setCopyFailedUrl(null);
    }, 2000);
  };

  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      apiFetch<SeoAuditPayload>(`/api/sites/${siteId}/seo-audit`, { signal }),
    enabled: siteId > 0,
  });

  const refreshMutation = useMutation({
    mutationFn: () =>
      apiFetch<SeoAuditPayload>(`/api/sites/${siteId}/seo-audit`, {
        method: 'POST',
        body: JSON.stringify({ action: 'run_live' }),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
    },
  });

  if (!siteId) {
    return (
      <div className="site-dashboard">
        <DashboardStateNotice
          title="Select a product"
          body="Choose a product to inspect its SEO and technical audit diagnostics."
        />
      </div>
    );
  }

  if (query.isPending) {
    return (
      <DashboardLoading
        title="SEO & Technical Audit"
        metrics={4}
        panels={3}
        showHeader={false}
        toolbar={!readOnly}
      />
    );
  }

  if (query.isError) {
    return (
      <div className="site-dashboard">
        <DashboardError
          title="SEO audit could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </div>
    );
  }

  const snapshot = query.data.snapshot;
  const refreshing = refreshMutation.isPending || (query.isFetching && !query.isPending);

  if (!snapshot) {
    return (
      <div className="site-dashboard">
        {refreshMutation.isError && (
          <div className="gsc-diagnostic" role="alert">
            <strong>Live audit could not complete</strong>
            <span>
              {refreshMutation.error instanceof Error
                ? refreshMutation.error.message
                : 'Try again in a moment.'}
            </span>
          </div>
        )}
        <DashboardStateNotice
          title="No SEO audit snapshot recorded yet"
          body="Run a live audit to inspect on-page metadata, sitemap and robots coverage, US keyword rankings, and demand gaps."
          action={
            !readOnly ? (
              <button
                className="gsc-sync-button"
                type="button"
                disabled={refreshMutation.isPending}
                onClick={() => refreshMutation.mutate()}
              >
                <FiRefreshCw
                  className={refreshMutation.isPending ? 'spinning' : ''}
                  aria-hidden="true"
                />
                {refreshMutation.isPending ? 'Running audit' : 'Run live audit'}
              </button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const findings = snapshot.findings ?? [];
  const rankedKeywords = snapshot.keywords?.ranked ?? [];
  const demandGaps = snapshot.keywords?.demandGaps ?? [];
  const technical = snapshot.technical;
  const h1s = technical.h1s ?? [];
  const sitemapSampleUrls = technical.sitemapSampleUrls ?? [];
  const brokenLinks = technical.brokenLinks ?? [];
  const aiCrawlers = technical.aiCrawlers ?? [];
  const braveSearch = technical.braveSearch;
  const braveSubmitCandidates = braveSearch?.submitCandidates.slice(0, 10) ?? [];
  const showAiBravePanel = aiCrawlers.length > 0 || Boolean(braveSearch);

  const issueCount = findings.filter(
    (item) => item.severity === 'critical' || item.severity === 'warning',
  ).length;
  const technicalHref = safeExternalHref(technical.url);
  const bestPosition =
    rankedKeywords.length > 0 ? Math.min(...rankedKeywords.map((item) => item.position)) : null;

  const sitemapHealthy =
    technical.sitemapStatus === 200 &&
    (technical.sitemapUrlCount ?? 0) > 0 &&
    technical.robotsTxtStatus === 200;
  const sitemapWarning =
    technical.sitemapStatus == null ||
    technical.sitemapStatus >= 400 ||
    technical.robotsTxtStatus == null ||
    technical.robotsTxtStatus >= 400;

  const onPageWarning =
    (technical.httpStatus != null && technical.httpStatus >= 400) ||
    !technical.title ||
    h1s.length === 0 ||
    brokenLinks.length > 0;
  const onPageHealthy =
    !onPageWarning &&
    (technical.httpStatus == null || (technical.httpStatus >= 200 && technical.httpStatus < 400)) &&
    Boolean(technical.canonical) &&
    Boolean(technical.metaDescription);

  const maxRankedVolume = Math.max(...rankedKeywords.map((item) => item.volume), 1);
  const maxGapVolume = Math.max(...demandGaps.map((item) => item.volume), 1);

  return (
    <div className="site-dashboard">
      <div className="gsc-status-line">
        <span className={issueCount > 0 ? 'chip c-warn' : 'chip c-ok'}>
          {findings.length > 0
            ? `${formatCount(findings.length)} ${findings.length === 1 ? 'finding' : 'findings'}`
            : 'Healthy'}
        </span>

        {technical.url &&
          (technicalHref ? (
            <a
              href={technicalHref}
              target="_blank"
              rel="noopener noreferrer"
              title={technical.url}
              style={{ color: 'var(--text)', textDecoration: 'none', fontWeight: 550 }}
            >
              {compactUrl(technical.url)}
            </a>
          ) : (
            <span title={technical.url}>{compactUrl(technical.url)}</span>
          ))}

        {snapshot.domainRank !== null && (
          <>
            <span>·</span>
            <span>Domain rank {formatCount(snapshot.domainRank)}</span>
          </>
        )}

        <span className="gsc-status-spacer" />

        <span title={snapshot.fetchedAt}>Audited {formatRelative(snapshot.fetchedAt)}</span>

        {!readOnly && (
          <button
            className="gsc-sync-button"
            type="button"
            disabled={refreshing}
            onClick={() => refreshMutation.mutate()}
          >
            <FiRefreshCw className={refreshing ? 'spinning' : ''} aria-hidden="true" />
            {refreshMutation.isPending ? 'Refreshing' : 'Refresh audit'}
          </button>
        )}
      </div>

      {refreshMutation.isError && (
        <div className="gsc-diagnostic" role="alert">
          <strong>Audit refresh could not complete</strong>
          <span>
            {refreshMutation.error instanceof Error
              ? refreshMutation.error.message
              : 'Try again in a moment.'}
          </span>
        </div>
      )}

      <div className="dashboard-metrics">
        <DashboardMetric
          label="US Ranked Keywords"
          value={formatCount(snapshot.rankedKeywordsTotal)}
          detail={
            bestPosition !== null
              ? `Top #${formatCount(bestPosition)} · ${formatCount(rankedKeywords.length)} sampled`
              : snapshot.rankedKeywordsTotal > 0
                ? '0 sampled in snapshot'
                : 'No US keyword rankings yet'
          }
          tone={snapshot.rankedKeywordsTotal > 0 ? 'positive' : 'neutral'}
        />
        <DashboardMetric
          label="Sitemap Coverage"
          value={
            technical.sitemapUrlCount !== null
              ? `${formatCount(technical.sitemapUrlCount)} URLs`
              : technical.sitemapStatus !== null
                ? `HTTP ${technical.sitemapStatus}`
                : 'Not found'
          }
          detail={`robots.txt ${technical.robotsTxtStatus !== null ? technical.robotsTxtStatus : 'missing'}${technical.sitemapUrlCount !== null && technical.sitemapStatus !== null ? ` · sitemap.xml ${technical.sitemapStatus}` : ''}`}
          tone={sitemapHealthy ? 'positive' : sitemapWarning ? 'warning' : 'neutral'}
        />
        <DashboardMetric
          label="Referring Domains"
          value={formatCount(snapshot.referringDomains)}
          detail={`${formatCount(snapshot.backlinks)} backlinks · ${formatCount(snapshot.brokenBacklinks)} broken`}
          tone={
            snapshot.brokenBacklinks > 0
              ? 'warning'
              : snapshot.referringDomains > 0
                ? 'positive'
                : 'neutral'
          }
        />
        <DashboardMetric
          label="On-Page Health"
          value={technical.httpStatus ? `HTTP ${technical.httpStatus}` : 'Checked'}
          detail={`Title ${formatCount(technical.titleLength)} chars · ${formatCount(h1s.length)} H1 · ${technical.canonical ? 'canonical set' : 'no canonical'}`}
          tone={onPageHealthy ? 'positive' : onPageWarning ? 'warning' : 'neutral'}
        />
      </div>

      <DashboardPanel
        title="Priority findings & quick wins"
        action={
          <PeriodBadge>
            {findings.length > 0
              ? `${formatCount(findings.length)} ${findings.length === 1 ? 'item' : 'items'}`
              : 'All clear'}
          </PeriodBadge>
        }
      >
        {findings.length === 0 ? (
          <div className="gsc-opportunity-empty">
            <strong>No critical issues detected.</strong>
            <span>
              Homepage metadata, crawl directives, and indexation signals look healthy in this
              snapshot.
            </span>
          </div>
        ) : (
          <div>
            {findings.map((finding, index) => {
              const pageHref = safeExternalHref(finding.pageUrl);
              return (
                <article
                  key={finding.id}
                  style={{
                    padding: '14px 20px',
                    borderTop: index > 0 ? '1px solid var(--border-soft)' : undefined,
                    display: 'grid',
                    gap: 6,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <span
                      className={finding.severity === 'opportunity' ? 'chip c-ok' : 'chip c-warn'}
                    >
                      {formatSeverityLabel(finding.severity)}
                    </span>
                    <strong
                      style={{
                        color: 'var(--text)',
                        fontSize: 14,
                        fontWeight: 600,
                      }}
                    >
                      {finding.title}
                    </strong>
                    {finding.metric && <span className="chip c-mute">{finding.metric}</span>}
                    {finding.pageUrl && (
                      <span
                        className="setting-value mono"
                        style={{
                          marginLeft: 'auto',
                        }}
                      >
                        {pageHref ? (
                          <a
                            href={pageHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: 'inherit', textDecoration: 'none' }}
                          >
                            {compactUrl(finding.pageUrl)}
                          </a>
                        ) : (
                          compactUrl(finding.pageUrl)
                        )}
                      </span>
                    )}
                  </div>
                  <p
                    style={{
                      margin: 0,
                      color: 'var(--text-2)',
                      fontSize: 12.5,
                      lineHeight: 1.5,
                    }}
                  >
                    {finding.detail}
                  </p>
                  <p
                    style={{
                      margin: 0,
                      color: 'var(--text)',
                      fontSize: 12.5,
                      lineHeight: 1.5,
                    }}
                  >
                    <strong style={{ fontWeight: 600 }}>Recommended fix:</strong>{' '}
                    {finding.recommendation}
                  </p>
                </article>
              );
            })}
          </div>
        )}
      </DashboardPanel>

      <SplitPanel
        title="Ranked keywords & demand gaps"
        description=""
        leftTitle="Ranked US keywords"
        left={
          rankedKeywords.length === 0 ? (
            <div className="state">No ranked US keywords recorded in this snapshot.</div>
          ) : (
            <div className="ranked-list has-header">
              <div className="ranked-head">
                <span>Keyword &amp; landing URL</span>
                <span className="ranked-head-values">
                  <span>Volume</span>
                  <span>CPC</span>
                </span>
              </div>
              {rankedKeywords.map((row, index) => {
                const targetHref = safeExternalHref(row.url);
                return (
                  <div
                    className="ranked-row"
                    style={barWidthStyle(row.volume, maxRankedVolume)}
                    key={`${row.keyword}:${row.url}:${index}`}
                  >
                    <div className="ranked-copy">
                      <span className="ranked-label" title={row.keyword}>
                        <span className="chip c-mute">#{formatCount(row.position)}</span>
                        <span>{row.keyword}</span>
                      </span>
                      <small title={row.url}>
                        {row.title ? `${row.title} · ` : ''}
                        {targetHref ? (
                          <a
                            href={targetHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: 'inherit', textDecoration: 'none' }}
                          >
                            {compactUrl(row.url)}
                          </a>
                        ) : (
                          compactUrl(row.url)
                        )}
                      </small>
                    </div>
                    <span className="ranked-value">
                      <strong>{formatCount(row.volume)}/mo</strong>
                      <small>{formatCpc(row.cpc)}</small>
                    </span>
                  </div>
                );
              })}
            </div>
          )
        }
        rightTitle="High-intent demand gaps"
        right={
          demandGaps.length === 0 ? (
            <div className="state">No high-intent demand gaps recorded in this snapshot.</div>
          ) : (
            <div className="ranked-list has-header">
              <div className="ranked-head">
                <span>Keyword &amp; page coverage</span>
                <span className="ranked-head-values">
                  <span>Volume</span>
                  <span>CPC</span>
                </span>
              </div>
              {demandGaps.map((gap, index) => (
                <div
                  className="ranked-row"
                  style={barWidthStyle(gap.volume, maxGapVolume)}
                  key={`${gap.keyword}:${index}`}
                >
                  <div className="ranked-copy">
                    <span className="ranked-label" title={gap.keyword}>
                      <span>{gap.keyword}</span>
                      {gap.competition && <span className="chip c-mute">{gap.competition}</span>}
                    </span>
                    <small title={gap.currentPage ?? undefined}>
                      {gap.currentPage
                        ? `Current page: ${compactUrl(gap.currentPage)}`
                        : 'No dedicated landing page targeting this term'}
                    </small>
                  </div>
                  <span className="ranked-value">
                    <strong>{formatCount(gap.volume)}/mo</strong>
                    <small>{formatCpc(gap.cpc)}</small>
                  </span>
                </div>
              ))}
            </div>
          )
        }
      />

      {showAiBravePanel && (
        <DashboardPanel
          title="AI Search & Brave Readiness"
          action={
            <a
              className="gsc-sync-button"
              href="https://search.brave.com/submit-url"
              target="_blank"
              rel="noopener noreferrer"
              style={{ textDecoration: 'none' }}
            >
              Open Brave submit-url
            </a>
          }
        >
          <div className="setting-list">
            {aiCrawlers.length > 0 && (
              <div className="setting-row">
                <span className="setting-label">AI &amp; search crawlers</span>
                <div
                  className="setting-value"
                  style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}
                >
                  {aiCrawlers.map((entry) => (
                    <span
                      key={entry.bot}
                      className={entry.allowed ? 'chip c-ok' : 'chip c-warn'}
                      title={entry.matchedRule ?? undefined}
                    >
                      {entry.bot}: {entry.allowed ? 'Allowed' : 'Blocked'}
                    </span>
                  ))}
                </div>
                <span
                  className={
                    aiCrawlers.every((entry) => entry.allowed) ? 'chip c-ok' : 'chip c-warn'
                  }
                >
                  {aiCrawlers.filter((entry) => entry.allowed).length}/{aiCrawlers.length} allowed
                </span>
              </div>
            )}

            {braveSearch && (
              <div className="setting-row">
                <span className="setting-label">Brave Search index</span>
                <span className="setting-value">
                  {braveSearch.status === 'ok'
                    ? `${formatCount(braveSearch.indexedSampleCount ?? 0)} sampled URL${(braveSearch.indexedSampleCount ?? 0) === 1 ? '' : 's'}${
                        braveSearch.safeSearchOffCount != null &&
                        braveSearch.safeSearchOffCount !== braveSearch.indexedSampleCount
                          ? ` (${formatCount(braveSearch.safeSearchOffCount)} with SafeSearch off)`
                          : ''
                      }`
                    : braveSearch.status === 'unconfigured'
                      ? 'Monid API key not configured for Brave probe'
                      : 'Brave probe failed during last audit'}
                </span>
                <span
                  className={
                    braveSearch.safeSearchFiltered === true
                      ? 'chip c-warn'
                      : braveSearch.status === 'ok'
                        ? (braveSearch.indexedSampleCount ?? 0) > 0
                          ? 'chip c-ok'
                          : 'chip c-mute'
                        : braveSearch.status === 'error'
                          ? 'chip c-warn'
                          : 'chip c-mute'
                  }
                >
                  {braveSearch.safeSearchFiltered === true
                    ? 'Filtered by SafeSearch'
                    : braveSearch.status === 'ok'
                      ? (braveSearch.indexedSampleCount ?? 0) > 0
                        ? 'Visible'
                        : 'No results'
                      : braveSearch.status === 'error'
                        ? 'Error'
                        : 'Unconfigured'}
                </span>
              </div>
            )}

            {braveSubmitCandidates.length > 0 && (
              <div className="setting-row">
                <span className="setting-label">Submit candidates</span>
                <div className="setting-value" style={{ display: 'grid', gap: 6 }}>
                  {braveSubmitCandidates.map((candidate, index) => {
                    const isCopied = copiedUrl === candidate.url;
                    const isFailed = copyFailedUrl === candidate.url;
                    return (
                      <div
                        key={`${candidate.url}:${index}`}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                        }}
                      >
                        <span
                          className="mono"
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={candidate.url}
                        >
                          {candidate.url}
                        </span>
                        <button
                          className="gsc-sync-button"
                          type="button"
                          style={{ flex: 'none' }}
                          onClick={() => void handleCopyUrl(candidate.url)}
                        >
                          {isCopied ? 'Copied' : isFailed ? 'Copy failed' : 'Copy URL'}
                        </button>
                      </div>
                    );
                  })}
                </div>
                <span className="chip c-mute">
                  {formatCount(braveSubmitCandidates.length)} missing
                </span>
              </div>
            )}
          </div>
        </DashboardPanel>
      )}

      <DashboardPanel
        title="Crawl & on-page diagnostics"
        action={
          <PeriodBadge>
            {technical.httpStatus ? `HTTP ${technical.httpStatus}` : 'Checked'}
          </PeriodBadge>
        }
      >
        <div className="setting-list">
          <div className="setting-row">
            <span className="setting-label">Homepage status</span>
            <span className="setting-value mono">{technical.url}</span>
            <span
              className={
                technical.httpStatus !== null &&
                technical.httpStatus >= 200 &&
                technical.httpStatus < 400
                  ? 'chip c-ok'
                  : 'chip c-warn'
              }
            >
              {technical.httpStatus !== null ? `HTTP ${technical.httpStatus}` : 'Unchecked'}
            </span>
          </div>

          <div className="setting-row">
            <span className="setting-label">Title tag</span>
            <span className="setting-value">{technical.title || 'Missing title tag'}</span>
            <span
              className={
                technical.titleLength >= 10 && technical.titleLength <= 70
                  ? 'chip c-ok'
                  : technical.titleLength === 0 || technical.titleLength > 70
                    ? 'chip c-warn'
                    : 'chip c-mute'
              }
            >
              {formatCount(technical.titleLength)} chars
            </span>
          </div>

          <div className="setting-row">
            <span className="setting-label">Meta description</span>
            <span className="setting-value">
              {technical.metaDescription || 'Missing meta description'}
            </span>
            <span
              className={
                technical.metaDescriptionLength >= 50 && technical.metaDescriptionLength <= 165
                  ? 'chip c-ok'
                  : technical.metaDescriptionLength === 0
                    ? 'chip c-warn'
                    : 'chip c-mute'
              }
            >
              {formatCount(technical.metaDescriptionLength)} chars
            </span>
          </div>

          <div className="setting-row">
            <span className="setting-label">H1 heading(s)</span>
            <span className="setting-value">
              {h1s.length > 0 ? h1s.join(' | ') : 'Missing H1 heading'}
            </span>
            <span className={h1s.length === 1 ? 'chip c-ok' : 'chip c-warn'}>
              {formatCount(h1s.length)} {h1s.length === 1 ? 'H1' : 'H1s'}
            </span>
          </div>

          <div className="setting-row">
            <span className="setting-label">Canonical URL</span>
            <span className="setting-value mono">
              {technical.canonical || 'No canonical URL set'}
            </span>
            <span className={technical.canonical ? 'chip c-ok' : 'chip c-warn'}>
              {technical.canonical ? 'Set' : 'Missing'}
            </span>
          </div>

          <div className="setting-row">
            <span className="setting-label">Robots meta &amp; robots.txt</span>
            <span className="setting-value mono">Meta: {technical.robotsMeta || 'none'}</span>
            <span className={technical.robotsTxtStatus === 200 ? 'chip c-ok' : 'chip c-warn'}>
              robots.txt{' '}
              {technical.robotsTxtStatus !== null ? `HTTP ${technical.robotsTxtStatus}` : 'missing'}
            </span>
          </div>

          <div className="setting-row">
            <span className="setting-label">Sitemap URLs</span>
            <div className="setting-value">
              <div>
                {technical.sitemapUrlCount !== null
                  ? `${formatCount(technical.sitemapUrlCount)} URLs discovered`
                  : 'Sitemap URL count unavailable'}
              </div>
              {sitemapSampleUrls.length > 0 && (
                <div
                  className="setting-value mono"
                  style={{
                    marginTop: 6,
                    display: 'grid',
                    gap: 3,
                  }}
                >
                  {sitemapSampleUrls.map((sampleUrl, index) => (
                    <span
                      key={`${sampleUrl}:${index}`}
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={sampleUrl}
                    >
                      {sampleUrl}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <span className={technical.sitemapStatus === 200 ? 'chip c-ok' : 'chip c-warn'}>
              {technical.sitemapStatus !== null ? `HTTP ${technical.sitemapStatus}` : 'Missing'}
            </span>
          </div>

          {brokenLinks.length > 0 && (
            <div className="setting-row">
              <span className="setting-label">Broken links</span>
              <div className="setting-value">
                <div className="setting-value mono" style={{ display: 'grid', gap: 4 }}>
                  {brokenLinks.map((item, index) => (
                    <div
                      key={`${item.url}:${index}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                      }}
                    >
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={item.url}
                      >
                        {item.url}
                      </span>
                      <span className="dashboard-tone-warning" style={{ flex: 'none' }}>
                        {typeof item.status === 'number' ? `HTTP ${item.status}` : item.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
              <span className="chip c-warn">{formatCount(brokenLinks.length)} broken</span>
            </div>
          )}
        </div>
      </DashboardPanel>
    </div>
  );
}
