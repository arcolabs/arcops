export const WORKSPACE_CONNECTION_PROVIDERS = [
  'google-search-console',
  'bing-webmaster',
  'yandex-webmaster',
  'github',
  'webhook',
  'lark',
  'slack',
  'email',
] as const;

export type WorkspaceConnectionProvider = (typeof WORKSPACE_CONNECTION_PROVIDERS)[number];

const WORKSPACE_CONNECTION_PROVIDER_LABELS: Record<WorkspaceConnectionProvider, string> = {
  'google-search-console': 'Google Search Console',
  'bing-webmaster': 'Bing Webmaster Tools',
  'yandex-webmaster': 'Yandex Webmaster',
  github: 'GitHub',
  webhook: 'Webhook',
  lark: 'Lark',
  slack: 'Slack',
  email: 'Email',
};

const LEGACY_WORKSPACE_CONNECTION_ROUTES: Record<string, WorkspaceConnectionProvider> = {
  'search-console': 'google-search-console',
  'organic-search': 'google-search-console',
  bing: 'bing-webmaster',
  yandex: 'yandex-webmaster',
  'source-control': 'github',
};

export function normalizeWorkspaceConnectionProvider(
  value: string,
): WorkspaceConnectionProvider | null {
  const current = WORKSPACE_CONNECTION_PROVIDERS.find((provider) => provider === value);
  return current ?? LEGACY_WORKSPACE_CONNECTION_ROUTES[value] ?? null;
}

export function workspaceConnectionProviderLabel(provider: WorkspaceConnectionProvider): string {
  return WORKSPACE_CONNECTION_PROVIDER_LABELS[provider];
}
