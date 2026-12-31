const CONNECT_HASH_SLUG_ALIASES: Record<string, string> = {
  'google-search-console': 'gsc',
  'search-console': 'gsc',
  'organic-search': 'gsc',
  'bing-webmaster': 'bing',
  'yandex-webmaster': 'yandex',
  'arcops-tracker': 'arcops_tracker',
  'product-analytics': 'arcops_tracker',
  analytics: 'arcops_tracker',
  tracker: 'arcops_tracker',
  revenue: 'stripe',
  'cloudflare-email': 'cloudflare_email',
  'custom-payments': 'custom_payments',
  'arcops-mailbox': 'arcops_mailbox',
  'mika-computer': 'mika_computer',
  web_widget: 'web-widget',
  widget: 'web-widget',
};

export function normalizeConnectHashSlug(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  return CONNECT_HASH_SLUG_ALIASES[cleaned] ?? cleaned;
}

export function connectModalHash(slug?: string | null): string {
  const normalized = normalizeConnectHashSlug(slug);
  return normalized ? `connect=${normalized}` : 'connect';
}

export function resolvePreservedHash(
  routerHash?: string | null,
  windowHash?: string | null,
): string | undefined {
  const fromRouter = routerHash?.replace(/^#/, '').trim();
  if (fromRouter) return fromRouter;
  const fromWindow = windowHash?.replace(/^#/, '').trim();
  return fromWindow ? fromWindow : undefined;
}

export const OAUTH_CALLBACK_SEARCH_KEYS = [
  'gsc_connected',
  'gsc_error',
  'bing',
  'code',
  'github_connected',
  'github_error',
  'email_connected',
  'email_error',
  'error',
] as const;

export type OAuthCallbackSearch = Partial<
  Record<(typeof OAUTH_CALLBACK_SEARCH_KEYS)[number], string>
>;

export function pickOAuthCallbackSearch(search: Record<string, unknown>): OAuthCallbackSearch {
  const out: OAuthCallbackSearch = {};
  for (const key of OAUTH_CALLBACK_SEARCH_KEYS) {
    const val = search[key];
    if (typeof val === 'string' && val.length > 0) {
      out[key] = val;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = String(val);
    }
  }
  return out;
}

export type LegacySiteIntegrationRedirect =
  | { kind: 'keep-email' }
  | { kind: 'workspace-notifications' }
  | { kind: 'connect-modal'; view: 'overview'; hash: string };

export function resolveLegacySiteIntegrationRedirect(
  provider?: string | null,
): LegacySiteIntegrationRedirect {
  const cleaned = provider?.trim().toLowerCase() ?? '';
  if (cleaned === 'notifications') {
    return { kind: 'workspace-notifications' };
  }
  if (cleaned === 'email') {
    return { kind: 'keep-email' };
  }
  return {
    kind: 'connect-modal',
    view: 'overview',
    hash: connectModalHash(cleaned || null),
  };
}

export function syncConnectAppsSelectedProductId({
  open,
  targetSiteId,
  currentSelectedProductId,
}: {
  open: boolean;
  targetSiteId: number;
  currentSelectedProductId: number;
}): number {
  if (open) {
    return targetSiteId > 0 ? targetSiteId : currentSelectedProductId;
  }
  return targetSiteId > 0 ? targetSiteId : 0;
}

export function resolveConnectAppsTargetSiteId({
  explicitTargetSiteId,
  currentSiteId,
}: {
  explicitTargetSiteId: number | null;
  currentSiteId: number;
}): number {
  if (
    explicitTargetSiteId !== null &&
    Number.isInteger(explicitTargetSiteId) &&
    explicitTargetSiteId > 0
  ) {
    return explicitTargetSiteId;
  }
  return Number.isInteger(currentSiteId) && currentSiteId > 0 ? currentSiteId : 0;
}
