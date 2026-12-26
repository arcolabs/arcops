import { useEffect, useState } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { ArrowSquareOutIcon, CheckCircleIcon } from '@phosphor-icons/react';

import type { AnalyticsRange } from '@/ui/analytics-range';
import { loadPublicSharedReport, publicSharedReportHead } from '@/lib/public-shared-report';
import { buildShareReportCtaSearch, recordShareReportCtaClick } from '@/lib/share-attribution';
import { SiteMark } from '@/ui/site-mark';
import { setActiveShareReportToken } from '@/ui/query-request';
import { ReportsView, type SharedReportModeContext } from '@/ui/site-dashboard/reports-view';
import '@/ui/app.css';
import '@/ui/kumo.css';

function normalizeDisplayDomain(domain: string | null | undefined): string {
  return (domain ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

export const Route = createFileRoute('/s/$token')({
  loader: ({ params }) => loadPublicSharedReport(params.token),
  head: ({ loaderData }) => publicSharedReportHead(loaderData),
  component: PublicSharedReportRoute,
});

function PublicSharedReportRoute() {
  const { token } = Route.useParams();
  const bootstrap = Route.useLoaderData();

  useEffect(() => {
    setActiveShareReportToken(token);
    return () => setActiveShareReportToken(null);
  }, [token]);

  const [rangeState, setRangeState] = useState<AnalyticsRange | null>(null);
  const [selectedSiteId, setSelectedSiteId] = useState<number>(bootstrap?.site.id ?? 0);
  const defaultPeriod = bootstrap?.share_link.default_range ?? '30d';
  const effectiveRange: AnalyticsRange = rangeState ?? { period: defaultPeriod };

  useEffect(() => {
    if (bootstrap?.site.id) setSelectedSiteId(bootstrap.site.id);
  }, [bootstrap?.site.id]);

  const maybeActiveSite = bootstrap
    ? ((bootstrap.sites ?? [bootstrap.site]).find((item) => item.id === selectedSiteId) ??
      bootstrap.site)
    : null;
  const cleanDomain = normalizeDisplayDomain(maybeActiveSite?.domain);
  const shareUid = bootstrap?.share_link.uid ?? null;

  if (!bootstrap) {
    return (
      <div
        style={{
          minHeight: '100vh',
          background: 'oklch(97.2% 0.002 260)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: 420,
            padding: '28px 24px',
            borderRadius: 18,
            background: '#fff',
            border: '1px solid oklch(91% 0.004 260)',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <strong style={{ fontSize: 15.5, color: 'oklch(16% 0.01 260)' }}>
            Shared report unavailable
          </strong>
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: 'oklch(50% 0.01 260)' }}>
            This report link does not exist or has been revoked by the product owner.
          </p>
          <Link
            to="/"
            style={{
              marginTop: 6,
              display: 'inline-flex',
              alignItems: 'center',
              height: 34,
              padding: '0 16px',
              borderRadius: 999,
              background: '#18181b',
              color: '#fff',
              fontSize: 12.5,
              fontWeight: 600,
              textDecoration: 'none',
            }}
          >
            Go to Arcops
          </Link>
        </div>
      </div>
    );
  }

  const { site, sites, share_link, shipped_cards } = bootstrap;
  const activeSite = maybeActiveSite ?? site;
  const sharedMode: SharedReportModeContext = {
    token,
    label: share_link.label,
    sections: share_link.sections,
    maskEmails: share_link.mask_emails !== false,
    site: activeSite,
    sites,
    shippedCards: shipped_cards,
    onSelectSite: setSelectedSiteId,
  };

  const externalSiteUrl = cleanDomain ? `https://${cleanDomain}` : null;
  const hasMultipleSites = Boolean(sites && sites.length > 1);

  const claimCtaSearch = buildShareReportCtaSearch({
    shareUid,
    domain: cleanDomain,
    website: cleanDomain,
    audit: true,
  });
  const generalCtaSearch = buildShareReportCtaSearch({
    shareUid,
    domain: cleanDomain,
  });

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--surface-inset)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Standalone Top Header */}
      <header
        style={{
          minHeight: 52,
          padding: '8px 20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            minWidth: 0,
          }}
        >
          {hasMultipleSites && sites ? (
            <nav
              aria-label="Products in this report"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 4,
                padding: 3,
                borderRadius: 'var(--radius-pill)',
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                maxWidth: '100%',
              }}
            >
              {sites.map((item) => {
                const selected = item.id === activeSite.id;
                const itemDomain = normalizeDisplayDomain(item.domain);
                const itemLabel = item.name?.trim() || itemDomain || 'Product';
                const showSeparateDomain =
                  Boolean(itemDomain) && itemDomain.toLowerCase() !== itemLabel.toLowerCase();
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedSiteId(item.id)}
                    aria-pressed={selected}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 7,
                      height: 30,
                      padding: '0 11px 0 6px',
                      border: 0,
                      borderRadius: 'var(--radius-pill)',
                      background: selected ? 'var(--brand-ink)' : 'transparent',
                      color: selected ? '#fff' : 'var(--text)',
                      font: 'inherit',
                      fontSize: 12.5,
                      fontWeight: selected ? 600 : 520,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <SiteMark
                      name={itemLabel}
                      domain={item.domain}
                      logoUrl={item.logo_url}
                      size="small"
                    />
                    <span>{itemLabel}</span>
                    {showSeparateDomain && (
                      <span
                        style={{
                          fontSize: 11.5,
                          fontWeight: 500,
                          color: selected ? 'rgba(255, 255, 255, 0.75)' : 'var(--text-2)',
                        }}
                      >
                        {itemDomain}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          ) : (
            <>
              <SiteMark
                name={activeSite.name || activeSite.domain || 'Product'}
                domain={activeSite.domain}
                logoUrl={activeSite.logo_url}
                size="small"
              />
              <strong
                style={{
                  fontSize: 14,
                  fontWeight: 650,
                  color: 'var(--text)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {activeSite.name || cleanDomain || 'Product'}
              </strong>
            </>
          )}

          {externalSiteUrl && (
            <a
              href={externalSiteUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12.5,
                color: 'var(--text-2)',
                textDecoration: 'none',
              }}
            >
              <span>{cleanDomain}</span>
              <ArrowSquareOutIcon size={12} />
            </a>
          )}

          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '2px 8px',
              borderRadius: 'var(--radius-pill)',
              background: 'var(--ok-bg)',
              color: 'var(--ok)',
              fontSize: 11.5,
              fontWeight: 600,
              flex: 'none',
            }}
          >
            <CheckCircleIcon size={13} weight="fill" />
            <span>Verified by Arcops</span>
          </span>

          {share_link.label && (
            <span
              style={{
                fontSize: 12.5,
                color: 'var(--text-2)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {share_link.label}
            </span>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            flex: 'none',
          }}
        >
          <Link
            to="/"
            search={generalCtaSearch as never}
            onClick={() =>
              recordShareReportCtaClick({
                cta: 'powered_by',
                shareUid,
                domain: cleanDomain,
                targetPath: '/',
              })
            }
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12,
              fontWeight: 560,
              color: 'var(--text-2)',
              textDecoration: 'none',
            }}
          >
            <span>Powered by Arcops</span>
          </Link>
          {cleanDomain ? (
            <Link
              to="/onboarding"
              search={claimCtaSearch as never}
              onClick={() =>
                recordShareReportCtaClick({
                  cta: 'claim_and_fix',
                  shareUid,
                  domain: cleanDomain,
                  targetPath: '/onboarding',
                })
              }
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                height: 30,
                padding: '0 12px',
                borderRadius: 'var(--radius-pill)',
                background: 'var(--brand-ink)',
                color: '#fff',
                fontSize: 12,
                fontWeight: 600,
                textDecoration: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              {`Claim & fix ${cleanDomain} →`}
            </Link>
          ) : (
            <Link
              to="/"
              search={generalCtaSearch as never}
              onClick={() =>
                recordShareReportCtaClick({
                  cta: 'audit_free',
                  shareUid,
                  domain: cleanDomain,
                  targetPath: '/',
                })
              }
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                height: 30,
                padding: '0 12px',
                borderRadius: 'var(--radius-pill)',
                background: 'var(--brand-ink)',
                color: '#fff',
                fontSize: 12,
                fontWeight: 600,
                textDecoration: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              Audit your site free →
            </Link>
          )}
          <Link
            to="/pricing"
            search={generalCtaSearch as never}
            onClick={() =>
              recordShareReportCtaClick({
                cta: 'view_plans',
                shareUid,
                domain: cleanDomain,
                targetPath: '/pricing',
              })
            }
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              height: 30,
              padding: '0 12px',
              borderRadius: 'var(--radius-pill)',
              border: '1px solid var(--border)',
              background: 'var(--surface)',
              color: 'var(--text)',
              fontSize: 12,
              fontWeight: 600,
              textDecoration: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            Get Arcops
          </Link>
        </div>
      </header>

      {/* Main Analytics Surface Card */}
      <main
        style={{
          flex: 1,
          padding: '0 14px 10px',
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
        }}
      >
        <div
          style={{
            flex: 1,
            borderRadius: 18,
            background: '#fff',
            border: '1px solid oklch(91% 0.004 260)',
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 'calc(100vh - 104px)',
          }}
        >
          <ReportsView
            workspaceId={`share_${token}`}
            siteId={activeSite.id}
            range={effectiveRange}
            sharedMode={sharedMode}
            onRangeChange={setRangeState}
          />
        </div>
      </main>

      <footer
        style={{
          padding: '6px 20px 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '8px 16px',
          fontSize: 12,
          color: 'var(--text-2)',
        }}
      >
        <span>
          Powered by{' '}
          <Link
            to="/"
            search={generalCtaSearch as never}
            onClick={() =>
              recordShareReportCtaClick({
                cta: 'powered_by',
                shareUid,
                domain: cleanDomain,
                targetPath: '/',
              })
            }
            style={{
              color: 'var(--text)',
              fontWeight: 560,
              textDecoration: 'none',
            }}
          >
            Arcops
          </Link>{' '}
          · Open-source ops control plane (AGPL-3.0)
        </span>
        <nav
          aria-label="Arcops attribution links"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 14,
          }}
        >
          <a
            href="https://github.com/arcolabs/arcops"
            target="_blank"
            rel="noopener noreferrer"
            style={{
              color: 'var(--text-2)',
              textDecoration: 'none',
            }}
          >
            GitHub
          </a>
          <Link
            to="/pricing"
            search={generalCtaSearch as never}
            onClick={() =>
              recordShareReportCtaClick({
                cta: 'view_plans',
                shareUid,
                domain: cleanDomain,
                targetPath: '/pricing',
              })
            }
            style={{
              color: 'var(--text-2)',
              textDecoration: 'none',
            }}
          >
            Pricing
          </Link>
        </nav>
      </footer>
    </div>
  );
}
