export const SITE_VIEWS = [
  'overview',
  'inbox',
  'social',
  'reports',
  'context',
  'settings',
] as const;

export type PrimarySiteView = (typeof SITE_VIEWS)[number];

export const LEGACY_SITE_VIEWS = [
  'mika',
  'mail',
  'work',
  'employee',
  'agent',
  'calendar',
  'analytics',
  'traffic',
  'campaigns',
  'search-console',
  'revenue',
  'funnels',
  'integrations',
  'billing',
] as const;

export type SiteView = PrimarySiteView | (typeof LEGACY_SITE_VIEWS)[number];

export function canonicalSiteView(value: string | undefined): PrimarySiteView {
  if (SITE_VIEWS.includes(value as PrimarySiteView)) return value as PrimarySiteView;
  if (value === 'mika' || value === 'mail') return 'inbox';
  if (value === 'employee' || value === 'calendar' || value === 'agent' || value === 'work')
    return 'overview';
  if (
    value === 'traffic' ||
    value === 'campaigns' ||
    value === 'funnels' ||
    value === 'revenue' ||
    value === 'analytics' ||
    value === 'search-console'
  )
    return 'reports';
  if (value === 'integrations' || value === 'billing') return 'settings';
  return 'overview';
}

export const SITE_EVIDENCE_SECTIONS = [
  { view: 'traffic', label: 'Acquisition' },
  { view: 'search-console', label: 'Organic search' },
  { view: 'analytics', label: 'Monitor' },
  { view: 'funnels', label: 'Funnels' },
  { view: 'revenue', label: 'Revenue' },
  { view: 'campaigns', label: 'Campaigns' },
] as const satisfies ReadonlyArray<{ view: SiteView; label: string }>;

export function isSiteEvidenceView(value: string | undefined): boolean {
  return SITE_EVIDENCE_SECTIONS.some(({ view }) => view === value);
}

export type SiteOrganicSearchProvider = 'google' | 'bing' | 'yandex';

export const SITE_ORGANIC_SEARCH_PROVIDERS: Array<{
  value: SiteOrganicSearchProvider;
  label: string;
}> = [
  { value: 'google', label: 'Google Search Console' },
  { value: 'bing', label: 'Bing Webmaster Tools' },
  { value: 'yandex', label: 'Yandex Webmaster' },
];
