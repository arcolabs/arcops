const SITE_INTEGRATION_PROVIDERS = [
  'google-search-console',
  'bing-webmaster',
  'yandex-webmaster',
  'github',
  'arcops-tracker',
  'stripe',
  'email',
  'telegram',
] as const;

export type SiteIntegrationProvider = (typeof SITE_INTEGRATION_PROVIDERS)[number];

const SITE_INTEGRATION_PROVIDER_LABELS: Record<SiteIntegrationProvider, string> = {
  'google-search-console': 'Google Search Console',
  'bing-webmaster': 'Bing Webmaster Tools',
  'yandex-webmaster': 'Yandex Webmaster',
  github: 'GitHub',
  'arcops-tracker': 'Arcops Tracker',
  stripe: 'Stripe',
  email: 'Email',
  telegram: 'Telegram',
};

const LEGACY_SITE_INTEGRATION_ROUTES: Record<string, SiteIntegrationProvider> = {
  'organic-search': 'google-search-console',
  'product-analytics': 'arcops-tracker',
  revenue: 'stripe',
  'search-console': 'google-search-console',
  bing: 'bing-webmaster',
  yandex: 'yandex-webmaster',
};

export function normalizeSiteIntegrationProvider(value: string): SiteIntegrationProvider | null {
  const current = SITE_INTEGRATION_PROVIDERS.find((provider) => provider === value);
  return current ?? LEGACY_SITE_INTEGRATION_ROUTES[value] ?? null;
}

export function siteIntegrationProviderLabel(provider: SiteIntegrationProvider): string {
  return SITE_INTEGRATION_PROVIDER_LABELS[provider];
}
