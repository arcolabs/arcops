import { createIsomorphicFn } from '@tanstack/react-start';
import {
  isShareLinkExpired,
  shouldMaskShareEmails,
  type ResolvedShareLink,
  type ShareableAnalyticsSection,
  type SiteShareLinkRange,
} from '@/lib/share-links-shared';
import { apiFetch } from '@/ui/query-request';

export type PublicSharedReportSite = {
  id: number;
  name: string;
  domain: string;
  logo_url: string | null;
  has_gsc: boolean;
  has_stripe: boolean;
  last_event_at: string | null;
};

export type PublicSharedReportBootstrapPayload = {
  site: PublicSharedReportSite;
  sites?: PublicSharedReportSite[];
  share_link: {
    uid: string;
    label: string;
    sections: ShareableAnalyticsSection[];
    mask_emails: boolean;
    default_range: SiteShareLinkRange;
    expires_at?: string | null;
    created_at: string;
    view_count?: number;
    last_viewed_at?: string | null;
  };
  shipped_cards: Array<{
    uid: string;
    title: string;
    stage: 'observing' | 'done';
    completed_at: string | null;
    observation_started_at: string | null;
    updated_at: string;
  }>;
};

export function presentPublicSharedReport(
  resolved: ResolvedShareLink | null,
): PublicSharedReportBootstrapPayload | null {
  if (!resolved || isShareLinkExpired(resolved.link)) return null;
  const sections = [...resolved.link.sections];

  return {
    site: {
      id: resolved.siteId,
      name: resolved.siteName,
      domain: resolved.siteDomain,
      logo_url: resolved.siteLogoUrl,
      has_gsc: sections.includes('search') ? resolved.hasGsc : false,
      has_stripe: sections.includes('revenue') ? resolved.hasStripe : false,
      last_event_at: sections.includes('traffic') ? resolved.lastEventAt : null,
    },
    ...(resolved.sites && resolved.sites.length > 1
      ? {
          sites: resolved.sites.map((item) => ({
            id: item.id,
            name: item.name,
            domain: item.domain,
            logo_url: item.logoUrl,
            has_gsc: sections.includes('search') ? item.hasGsc : false,
            has_stripe: sections.includes('revenue') ? item.hasStripe : false,
            last_event_at: sections.includes('traffic') ? item.lastEventAt : null,
          })),
        }
      : {}),
    share_link: {
      uid: resolved.link.uid,
      label: resolved.link.label,
      sections,
      mask_emails: shouldMaskShareEmails(resolved.link),
      default_range: resolved.link.defaultRange,
      ...(resolved.link.expiresAt ? { expires_at: resolved.link.expiresAt } : {}),
      created_at: resolved.link.createdAt,
      ...(typeof resolved.link.viewCount === 'number'
        ? { view_count: resolved.link.viewCount }
        : {}),
      ...(resolved.link.lastViewedAt !== undefined
        ? { last_viewed_at: resolved.link.lastViewedAt }
        : {}),
    },
    shipped_cards: [],
  };
}

const loadPublicSharedReportIsomorphic = createIsomorphicFn()
  .server(async (token: string): Promise<PublicSharedReportBootstrapPayload | null> => {
    const { loadPublicSharedReportFromServer } = await import('./public-shared-report.server');
    return loadPublicSharedReportFromServer(token);
  })
  .client(async (token: string): Promise<PublicSharedReportBootstrapPayload | null> => {
    try {
      return await apiFetch<PublicSharedReportBootstrapPayload>(
        `/api/public/shared-reports/${encodeURIComponent(token)}`,
      );
    } catch {
      return null;
    }
  });

export async function loadPublicSharedReport(
  token: string,
): Promise<PublicSharedReportBootstrapPayload | null> {
  return loadPublicSharedReportIsomorphic(token);
}

function formatMultiProductNames(sites: readonly PublicSharedReportSite[]): string {
  const names = sites.map((item) => item.name.trim() || item.domain.trim()).filter(Boolean);
  const visible = names.slice(0, 4);
  const overflow = names.length - visible.length;
  if (visible.length === 0) return 'Selected products';
  if (overflow > 0) {
    return `${visible.join(', ')} + ${overflow} more`;
  }
  if (visible.length === 1) return visible[0]!;
  if (visible.length === 2) return `${visible[0]} & ${visible[1]}`;
  return `${visible.slice(0, -1).join(', ')} & ${visible[visible.length - 1]}`;
}

export function publicSharedReportHead(
  data: PublicSharedReportBootstrapPayload | null | undefined,
) {
  const isMultiProduct = Boolean(data?.sites && data.sites.length > 1);
  const productName = data?.site.name.trim() || data?.site.domain.trim() || 'this product';
  const multiProductNames = isMultiProduct ? formatMultiProductNames(data!.sites!) : '';
  const title = !data
    ? 'Shared report unavailable | Arcops'
    : isMultiProduct
      ? `${multiProductNames} - Multi-Product SEO & Authority Report | Arcops`
      : `${data.share_link.label.trim() || 'Shared report'} | ${productName} | Arcops`;
  const description = !data
    ? 'This shared report link does not exist or has been revoked.'
    : isMultiProduct
      ? `View the multi-product SEO, authority, and analytics report for ${multiProductNames} (${data.sites!.length} products), powered by Arcops.`
      : `View the shared product analytics report for ${productName}, powered by Arcops.`;

  return {
    meta: [
      { title },
      { name: 'description', content: description },
      { name: 'robots', content: 'noindex, nofollow' },
      { property: 'og:type', content: 'website' },
      { property: 'og:title', content: title },
      { property: 'og:description', content: description },
      { name: 'twitter:title', content: title },
      { name: 'twitter:description', content: description },
    ],
  };
}
