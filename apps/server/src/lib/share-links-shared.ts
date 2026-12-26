// Client-safe share-link types, constants, and pure helpers.
// Keep this module strictly free of database, Node.js, or server-only imports
// so UI components and route loaders never pull server dependencies into
// browser chunks.

export const SHAREABLE_ANALYTICS_SECTIONS = [
  'traffic',
  'search',
  'authority',
  'audit',
  'campaigns',
  'funnels',
  'revenue',
] as const;

export type ShareableAnalyticsSection = (typeof SHAREABLE_ANALYTICS_SECTIONS)[number];

export const DEFAULT_SHARE_LINK_SECTIONS: readonly ShareableAnalyticsSection[] = [
  'traffic',
  'search',
  'authority',
];

export const SHARE_LINK_RANGES = ['7d', '30d', '90d'] as const;
export type SiteShareLinkRange = (typeof SHARE_LINK_RANGES)[number];

export type SiteShareLink = {
  uid: string;
  token: string;
  label: string;
  sections: ShareableAnalyticsSection[];
  siteIds?: number[];
  maskEmails: boolean;
  defaultRange: SiteShareLinkRange;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
  viewCount?: number;
  lastViewedAt?: string | null;
};

export type ResolvedShareSite = {
  id: number;
  name: string;
  domain: string;
  logoUrl: string | null;
  hasGsc: boolean;
  hasStripe: boolean;
  lastEventAt: string | null;
};

export type ResolvedShareLink = {
  siteId: number;
  orgId: string;
  siteName: string;
  siteDomain: string;
  siteLogoUrl: string | null;
  hasGsc: boolean;
  hasStripe: boolean;
  lastEventAt: string | null;
  sites?: ResolvedShareSite[];
  link: SiteShareLink;
};

export function parseShareTokenSiteId(token: string): number | null {
  const match = /^s_([0-9a-z]{1,8})_[0-9A-Za-z]{20,48}$/.exec(token.trim());
  if (!match?.[1]) return null;
  const siteId = Number.parseInt(match[1], 36);
  if (!Number.isSafeInteger(siteId) || siteId <= 0) return null;
  return siteId;
}

export function maskCustomerEmail(email: string | null | undefined): string | null {
  if (!email || typeof email !== 'string') return null;
  const trimmed = email.trim();
  if (!trimmed) return null;
  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0) {
    return `${trimmed.slice(0, 1)}***`;
  }
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  const visiblePrefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  if (!domain) {
    return `${visiblePrefix}***`;
  }
  return `${visiblePrefix}***@${domain}`;
}

export function isShareLinkExpired(
  link: Pick<SiteShareLink, 'expiresAt'>,
  now: Date = new Date(),
): boolean {
  if (link.expiresAt === undefined || link.expiresAt === null) return false;
  if (typeof link.expiresAt !== 'string') return true;
  const trimmed = link.expiresAt.trim();
  if (!trimmed) return false;
  const expiresMs = Date.parse(trimmed);
  if (!Number.isFinite(expiresMs)) return true;
  return expiresMs <= now.getTime();
}

export function shouldMaskShareEmails(
  shareLink: Pick<SiteShareLink, 'maskEmails'> | null | undefined,
): boolean {
  return shareLink ? shareLink.maskEmails !== false : false;
}

export function shareLinkAllowsSection(
  shareLink: Pick<SiteShareLink, 'sections'> | null | undefined,
  section: ShareableAnalyticsSection,
): boolean {
  return !shareLink || (Array.isArray(shareLink.sections) && shareLink.sections.includes(section));
}
