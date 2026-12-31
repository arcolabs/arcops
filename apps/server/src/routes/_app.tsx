import {
  createFileRoute,
  Link,
  Navigate,
  Outlet,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Sidebar } from '@cloudflare/kumo/components/sidebar';
import { LinkProvider } from '@cloudflare/kumo/utils';
import type { Icon as PhosphorIcon } from '@phosphor-icons/react';
import {
  BuildingsIcon,
  CaretDownIcon,
  CaretRightIcon,
  ChartBarIcon,
  ClipboardTextIcon,
  CpuIcon,
  CubeIcon,
  CurrencyDollarIcon,
  GearIcon,
  HouseIcon,
  KeyIcon,
  PaperPlaneTiltIcon,
  PlugsConnectedIcon,
  SignOutIcon,
  TrayIcon,
  UserIcon,
  UsersIcon,
} from '@phosphor-icons/react';

import { normalizeAuthReturnTo } from '@/lib/auth-routing';
import { signOut, useSession, useWorkspace } from '@/ui/use-session';
import { AccountAvatar } from '@/ui/account-settings';
import {
  analyticsRangeFromSearch,
  analyticsRangeToSearch,
  validateAnalyticsRangeSearch,
} from '@/ui/analytics-range';
import { ArcopsWordmark } from '@/ui/logo';
import { AuthRouteError } from '@/ui/auth-route-state';
import { AppShellLoading } from '@/ui/loading-states';
import '@/ui/onboarding.css';
import { PortfolioMark, SiteMark } from '@/ui/site-mark';
import { readRememberedProductId, rememberProductId } from '@/ui/product-selection';
import {
  sessionQueryOptions,
  sitePlatformBillingQueryOptions,
  siteSummaryQueryOptions,
  sitesQueryOptions,
  workspaceQueryOptions,
} from '@/ui/query-options';
import { ContextualSidebar, type ContextualSidebarSection } from '@/ui/contextual-sidebar';
import { subscribeConnectorCompletion } from '@/ui/connector-popup';
import {
  connectModalHash,
  normalizeConnectHashSlug,
  pickOAuthCallbackSearch,
  resolveConnectAppsTargetSiteId,
  resolvePreservedHash,
} from '@/ui/site-dashboard/connect-modal-state';
import { GrokConnectAppsModal, GrokSettingsModal } from '@/ui/site-dashboard/grok-modals';
import { canonicalSiteView } from '@/ui/site-navigation';
import {
  workspacePath,
  WorkspaceKumoRouterLink,
  WorkspaceRouteProvider,
  type WorkspaceModalTab,
} from '@/ui/workspace-route';
import {
  workspaceSettingsSection,
  WORKSPACE_SETTINGS_SECTIONS,
  type WorkspaceSettingsSection,
} from '@/ui/workspace-settings-nav';
import '@/ui/app.css';
import '@/ui/kumo.css';

// App shell owns the session gate, workspace/site context, and shared
// navigation. Child routes render their functional surface into <Outlet />.
export async function loadAppShell(
  queryClient: QueryClient,
  browser = typeof window !== 'undefined',
) {
  if (!browser) return;
  const session = await queryClient.ensureQueryData(sessionQueryOptions());
  if (!session?.user) return;
  const workspace = await queryClient.ensureQueryData(workspaceQueryOptions());
  if (workspace.status !== 'ready') return;
  // Warm the Product list used by the primary dashboard navigation.
  void queryClient.prefetchQuery(sitesQueryOptions(workspace.workspace.id, false));
}

export const Route = createFileRoute('/_app')({
  ssr: false,
  pendingComponent: AppShellLoading,
  pendingMs: 300,
  pendingMinMs: 240,
  loader: ({ context }) => loadAppShell(context.queryClient),
  component: AppShellLayout,
});

const EvidenceIcon = ChartBarIcon;
const WORKSPACE_SETTINGS_ICONS: Record<WorkspaceSettingsSection, PhosphorIcon> = {
  general: BuildingsIcon,
  members: UsersIcon,
  integrations: PlugsConnectedIcon,
  destinations: PaperPlaneTiltIcon,
  'api-keys': KeyIcon,
  billing: CurrencyDollarIcon,
  audit: ClipboardTextIcon,
};

type AppMode = 'dashboard' | 'agent';
type RememberedModeRoute = {
  pathname: string;
  search: Record<string, unknown>;
};

function rememberedModeRouteKey(workspaceId: string, productId: number, mode: AppMode): string {
  return `arcops.mode-route.${workspaceId}.${productId}.${mode}`;
}

function readRememberedModeRoute(
  workspaceId: string,
  workspaceSlug: string,
  productId: number,
  mode: AppMode,
): RememberedModeRoute | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(rememberedModeRouteKey(workspaceId, productId, mode));
    if (!raw) return null;
    const route = JSON.parse(raw) as RememberedModeRoute;
    const workspacePrefix = `/w/${encodeURIComponent(workspaceSlug)}/`;
    const productAgentPath = `${workspacePrefix}sites/${productId}/agent`;
    if (!route.pathname.startsWith(workspacePrefix)) return null;
    if (mode === 'agent' && route.pathname !== productAgentPath) return null;
    if (mode === 'dashboard' && route.pathname === productAgentPath) return null;
    return route;
  } catch {
    return null;
  }
}

function rememberModeRoute(
  workspaceId: string,
  productId: number,
  mode: AppMode,
  route: RememberedModeRoute,
): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      rememberedModeRouteKey(workspaceId, productId, mode),
      JSON.stringify(route),
    );
  } catch {
    // Route-backed mode remains functional when browser storage is unavailable.
  }
}

function canonicalModeSearch(
  pathname: string,
  search: Record<string, unknown>,
): Record<string, unknown> {
  if (/\/sites\/\d+\/growth$/.test(pathname)) {
    return typeof search.work === 'string' && search.work.trim() ? { work: search.work } : {};
  }
  if (/\/sites\/\d+\/agent$/.test(pathname)) {
    return typeof search.thread === 'string' && search.thread.trim()
      ? { thread: search.thread }
      : {};
  }
  if (/\/sites\/\d+\/context$/.test(pathname)) {
    const context = Number(search.context);
    return Number.isInteger(context) && context > 0 ? { context } : {};
  }
  return search;
}

type ParsedModalHash =
  | { kind: 'settings'; tab: WorkspaceModalTab }
  | { kind: 'connect'; slug: string | null }
  | null;

function parseModalHash(rawHash: string): ParsedModalHash {
  const clean = rawHash.replace(/^#/, '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (lower === 'settings' || lower === 'general' || lower === 'account') {
    return { kind: 'settings', tab: 'general' };
  }
  if (lower === 'members' || lower === 'settings-members' || lower === 'team') {
    return { kind: 'settings', tab: 'members' };
  }
  if (lower === 'upgrade' || lower === 'billing' || lower === 'usage' || lower === 'credits') {
    return { kind: 'settings', tab: 'usage' };
  }
  if (lower === 'api-keys' || lower === 'api') {
    return { kind: 'settings', tab: 'api' };
  }
  if (lower === 'connect') {
    return { kind: 'connect', slug: null };
  }
  const connectMatch = clean.match(/^connect[=/:](.+)$/i);
  if (connectMatch) {
    return { kind: 'connect', slug: normalizeConnectHashSlug(connectMatch[1]) };
  }
  return null;
}

function settingsModalHash(tab: WorkspaceModalTab = 'general'): string {
  if (tab === 'usage') return 'upgrade';
  if (tab === 'members') return 'settings-members';
  if (tab === 'api') return 'api-keys';
  return 'settings';
}

function AppShellLayout() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const location = useRouterState({ select: (state) => state.location });
  const authReturnTo = normalizeAuthReturnTo(location.href);
  const { status, session } = useSession();
  const workspace = useWorkspace(status === 'authed');
  const [signingOut, setSigningOut] = useState(false);
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [workspaceSwitchError, setWorkspaceSwitchError] = useState('');
  const [routeWorkspaceError, setRouteWorkspaceError] = useState('');
  const [connectAppsTargetSiteId, setConnectAppsTargetSiteId] = useState<number | null>(null);
  const [currentProductChoice, setCurrentProductChoice] = useState<{
    workspaceId: string;
    productId: number;
  } | null>(null);
  const workspaceId = workspace.status === 'ready' ? workspace.workspace.id : '';
  const workspaceRouteMatch = location.pathname.match(/^\/w\/([^/]+)(\/.*)?$/);
  const routeWorkspaceSlug = workspaceRouteMatch
    ? safeDecodeURIComponent(workspaceRouteMatch[1])
    : null;
  const workspacePathname = workspaceRouteMatch?.[2] || location.pathname;
  const sitePathMatch = workspacePathname.match(/^\/sites\/(\d+)(?:\/([^/]+))?/);
  const routeSiteView = sitePathMatch?.[2];
  const workspaceConfigurationActive = workspacePathname.startsWith('/settings');
  const workspaceConnectionsActive = workspacePathname.startsWith('/settings/integrations');
  const workspaceSettingsActive = workspaceConfigurationActive && !workspaceConnectionsActive;
  const inboxSearch = location.search as Record<string, unknown>;
  const settingsBillingSiteId =
    workspacePathname === '/settings/billing' ? Number(inboxSearch.site) : NaN;
  const explicitSiteId = sitePathMatch ? Number(sitePathMatch[1]) : settingsBillingSiteId;
  // Tracker identity. t.js keeps identity in memory only, so a full page load
  // starts anonymous again; restating it here is what lets dashboard pageviews,
  // product events and the later Stripe handoff resolve to one person. The call
  // is cheap and de-duplicated by the tracker, so re-running after a workspace
  // switch is intentional.
  const trackerUserId = session?.user?.id ?? '';
  const trackerUserEmail = session?.user?.email ?? '';
  useEffect(() => {
    if (status !== 'authed' || (!trackerUserId && !trackerUserEmail)) return;
    const identifyUser = () => {
      const tracker = (window as { ts?: { identify?: (identity: unknown) => void } }).ts;
      if (!tracker?.identify) return false;
      if (trackerUserId) {
        tracker.identify({
          user: { id: trackerUserId, ...(trackerUserEmail ? { email: trackerUserEmail } : {}) },
          ...(workspaceId ? { account: { id: workspaceId } } : {}),
        });
      } else {
        // A session without a user id still names the person; the tracker's
        // legacy form ties their events to the email instead of dropping them.
        tracker.identify(trackerUserEmail);
      }
      return true;
    };
    if (identifyUser()) return;
    // The tracker is deferred, so on a cold load it can land after this effect.
    const retry = window.setInterval(() => {
      if (identifyUser()) window.clearInterval(retry);
    }, 250);
    const giveUp = window.setTimeout(() => window.clearInterval(retry), 10_000);
    return () => {
      window.clearInterval(retry);
      window.clearTimeout(giveUp);
    };
  }, [status, trackerUserId, trackerUserEmail, workspaceId]);
  const sites = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const [rawHash, setRawHash] = useState<string>(() => {
    if (typeof window !== 'undefined' && window.location.hash) {
      return window.location.hash;
    }
    const initialRouterHash = location.hash?.replace(/^#/, '').trim();
    return initialRouterHash ? `#${initialRouterHash}` : '';
  });
  const lastRouterHashRef = useRef<string>(location.hash ?? '');
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const rawRouterHash = location.hash ?? '';
    const cleanRouterHash = rawRouterHash.replace(/^#/, '').trim();
    const routerHashChanged = rawRouterHash !== lastRouterHashRef.current;
    lastRouterHashRef.current = rawRouterHash;
    const syncFromWindow = () => {
      setRawHash(window.location.hash);
    };
    if (window.location.hash) {
      setRawHash(window.location.hash);
    } else if (routerHashChanged && cleanRouterHash) {
      setRawHash(`#${cleanRouterHash}`);
    } else {
      setRawHash('');
    }
    window.addEventListener('hashchange', syncFromWindow);
    window.addEventListener('popstate', syncFromWindow);
    return () => {
      window.removeEventListener('hashchange', syncFromWindow);
      window.removeEventListener('popstate', syncFromWindow);
    };
  }, [location.pathname, location.searchStr, location.hash]);

  const applyModalHash = (nextHash: string | null, opts?: { replace?: boolean }) => {
    const clean = nextHash ? nextHash.replace(/^#/, '').trim() : '';
    if (typeof window !== 'undefined') {
      const currentClean = window.location.hash.replace(/^#/, '').trim();
      const nextUrl = `${window.location.pathname}${window.location.search}${clean ? `#${clean}` : ''}`;
      if (clean !== currentClean) {
        if (!clean || opts?.replace) {
          window.history.replaceState(window.history.state, '', nextUrl);
        } else {
          window.history.pushState(window.history.state, '', nextUrl);
        }
      }
    }
    setRawHash(clean ? `#${clean}` : '');
  };

  const parsedModal = parseModalHash(rawHash);
  const settingsModalOpen = parsedModal?.kind === 'settings';
  const settingsModalTab: WorkspaceModalTab =
    parsedModal?.kind === 'settings' ? parsedModal.tab : 'general';
  const connectAppsModalOpen = parsedModal?.kind === 'connect';
  const connectAppsInitialSlug = parsedModal?.kind === 'connect' ? parsedModal.slug : null;
  useEffect(() => {
    if (!connectAppsModalOpen) {
      setConnectAppsTargetSiteId(null);
    }
  }, [connectAppsModalOpen]);
  const [expandedProductId, setExpandedProductId] = useState<number | null | undefined>(undefined);
  const rememberedSiteId =
    currentProductChoice?.workspaceId === workspaceId
      ? currentProductChoice.productId
      : readRememberedProductId(workspaceId);
  const defaultSiteId =
    sites.data?.sites.find((site) => site.id === rememberedSiteId)?.id ??
    sites.data?.sites[0]?.id ??
    NaN;
  const currentSiteId = Number.isInteger(explicitSiteId) ? explicitSiteId : defaultSiteId;
  const currentSiteSummary = useQuery({
    ...siteSummaryQueryOptions(workspaceId, explicitSiteId),
    enabled: Boolean(
      workspaceId &&
      sitePathMatch &&
      Number.isInteger(explicitSiteId) &&
      sites.isSuccess &&
      !sites.data.sites.some((site) => site.id === explicitSiteId),
    ),
  });
  const sidebarBillingQuery = useQuery({
    ...sitePlatformBillingQueryOptions(
      workspaceId,
      Number.isInteger(currentSiteId) && currentSiteId > 0 ? currentSiteId : 0,
    ),
    enabled: Boolean(workspaceId && Number.isInteger(currentSiteId) && currentSiteId > 0),
  });
  const sidebarPlanTier = sidebarBillingQuery.data?.workspace_usage?.plan_tier ?? 'free_trial';
  const activeWorkspaceSlug = workspace.status === 'ready' ? workspace.workspace.slug : null;
  const routeWorkspace =
    workspace.status === 'ready' && routeWorkspaceSlug
      ? workspace.workspaces.find((candidate) => candidate.slug === routeWorkspaceSlug)
      : null;
  const routeWorkspaceId = routeWorkspace?.id ?? null;
  const routeWorkspaceMismatch = Boolean(
    routeWorkspaceSlug && activeWorkspaceSlug && routeWorkspaceSlug !== activeWorkspaceSlug,
  );

  useEffect(() => {
    if (!workspaceId || !Number.isInteger(currentSiteId)) return;
    if (/\/(?:settings|integrations|billing)(?:\/|$)/.test(workspacePathname)) return;
    rememberModeRoute(workspaceId, currentSiteId, 'dashboard', {
      pathname: location.pathname,
      search: canonicalModeSearch(location.pathname, location.search as Record<string, unknown>),
    });
  }, [
    currentSiteId,
    location.href,
    location.pathname,
    location.search,
    workspaceId,
    workspacePathname,
  ]);

  useEffect(() => {
    const slug = routeWorkspaceSlug || activeWorkspaceSlug;
    if (!slug) return;
    if (typeof window !== 'undefined') {
      const searchParams = new URLSearchParams(window.location.search);
      const connectParam = searchParams.get('connect');
      if (connectParam !== null) {
        const targetHash = connectModalHash(connectParam);
        const rawSiteParam = Number(searchParams.get('site'));
        const urlTargetSiteId =
          Number.isInteger(rawSiteParam) && rawSiteParam > 0 ? rawSiteParam : null;
        const resolvedTargetSiteId = resolveConnectAppsTargetSiteId({
          explicitTargetSiteId: urlTargetSiteId,
          currentSiteId: explicitSiteId,
        });
        if (resolvedTargetSiteId > 0) {
          setConnectAppsTargetSiteId(resolvedTargetSiteId);
          if (workspaceId) {
            rememberProductId(workspaceId, resolvedTargetSiteId);
            setCurrentProductChoice({ workspaceId, productId: resolvedTargetSiteId });
          }
        }
        searchParams.delete('connect');
        const nextSearch = searchParams.toString();
        window.history.replaceState(
          window.history.state,
          '',
          `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}#${targetHash}`,
        );
        setRawHash(`#${targetHash}`);
        return;
      }
    }
    const workspaceIntegrationsMatch = workspacePathname.match(
      /^\/settings\/integrations(?:\/([^/]+))?(?:\/|$)/,
    );
    const providerFromPath = workspaceIntegrationsMatch?.[1];
    const isDirectOnlyIntegrationRoute =
      providerFromPath === 'email' ||
      providerFromPath === 'webhook' ||
      providerFromPath === 'lark' ||
      providerFromPath === 'slack' ||
      providerFromPath === 'notifications';
    if (workspaceIntegrationsMatch && !isDirectOnlyIntegrationRoute) {
      const searchObj = (location.search as Record<string, unknown>) ?? {};
      const providerFromSearch = typeof searchObj.provider === 'string' ? searchObj.provider : null;
      const oauthSearch = pickOAuthCallbackSearch(searchObj);
      const targetHash = connectModalHash(providerFromPath ?? providerFromSearch);
      const targetSite =
        Number.isInteger(explicitSiteId) && explicitSiteId > 0 ? explicitSiteId : null;
      const remembered =
        workspaceId && targetSite
          ? readRememberedModeRoute(workspaceId, slug, targetSite, 'dashboard')
          : null;
      const fallbackTo =
        remembered && !/\/(?:settings|integrations|billing)(?:\/|$)/.test(remembered.pathname)
          ? remembered.pathname
          : workspacePath(slug, '/analytics');
      const nextSearch = remembered
        ? { ...(remembered.search as Record<string, unknown>), ...oauthSearch }
        : targetSite
          ? { site: targetSite, ...oauthSearch }
          : oauthSearch;
      void navigate({
        to: fallbackTo,
        ...(Object.keys(nextSearch).length > 0 ? { search: nextSearch as never } : {}),
        hash: targetHash,
        replace: true,
      });
      setRawHash(`#${targetHash}`);
      return;
    }
    if (
      workspacePathname === '/settings/billing' ||
      /^\/sites\/\d+\/billing$/.test(workspacePathname)
    ) {
      const targetSite =
        Number.isInteger(explicitSiteId) && explicitSiteId > 0 ? explicitSiteId : null;
      const remembered =
        workspaceId && targetSite
          ? readRememberedModeRoute(workspaceId, slug, targetSite, 'dashboard')
          : null;
      const fallbackTo =
        remembered && !/\/(?:settings|integrations|billing)(?:\/|$)/.test(remembered.pathname)
          ? remembered.pathname
          : workspacePath(slug, '/overview');
      void navigate({
        to: fallbackTo,
        search: (remembered ? remembered.search : location.search) as never,
        hash: 'upgrade',
        replace: true,
      });
      setRawHash('#upgrade');
      return;
    }
    if (
      workspacePathname === '/settings' ||
      workspacePathname === '/settings/' ||
      workspacePathname === '/settings/general' ||
      workspacePathname === '/settings/members'
    ) {
      const targetSite =
        Number.isInteger(explicitSiteId) && explicitSiteId > 0 ? explicitSiteId : null;
      const remembered =
        workspaceId && targetSite
          ? readRememberedModeRoute(workspaceId, slug, targetSite, 'dashboard')
          : null;
      const fallbackTo =
        remembered && !/\/(?:settings|integrations|billing)(?:\/|$)/.test(remembered.pathname)
          ? remembered.pathname
          : workspacePath(slug, '/overview');
      const targetHash =
        workspacePathname === '/settings/members' ? 'settings-members' : 'settings';
      void navigate({
        to: fallbackTo,
        search: (remembered ? remembered.search : location.search) as never,
        hash: targetHash,
        replace: true,
      });
      setRawHash(`#${targetHash}`);
      return;
    }
    if (workspacePathname === '/settings/api-keys') {
      void navigate({
        to: workspacePath(slug, '/agents'),
        replace: true,
      });
      return;
    }
    const existingHash = resolvePreservedHash(
      location.hash,
      typeof window !== 'undefined' ? window.location.hash : undefined,
    );
    if (workspacePathname === '/tasks' || workspacePathname === '/work') {
      void navigate({
        to: workspacePath(slug, '/overview'),
        search: location.search as never,
        ...(existingHash ? { hash: existingHash } : {}),
        replace: true,
      });
      return;
    }
    if (workspacePathname === '/mail') {
      void navigate({
        to: workspacePath(slug, '/inbox'),
        search: location.search as never,
        ...(existingHash ? { hash: existingHash } : {}),
        replace: true,
      });
      return;
    }
    if (workspacePathname === '/sites' || workspacePathname === '/sites/') {
      void navigate({
        to: workspacePath(slug, '/products'),
        search: location.search as never,
        ...(existingHash ? { hash: existingHash } : {}),
        replace: true,
      });
      return;
    }
    const legacySiteMatch = workspacePathname.match(
      /^\/sites\/(\d+)\/(mika|inbox|work|calendar|overview|social|mail|reports)$/,
    );
    if (legacySiteMatch) {
      const legacySiteId = Number(legacySiteMatch[1]);
      const legacyView = legacySiteMatch[2];
      if (legacyView === 'mika' || legacyView === 'inbox' || legacyView === 'mail') {
        void navigate({
          to: workspacePath(slug, '/inbox'),
          search: { ...(location.search as Record<string, unknown>), site: legacySiteId } as never,
          ...(existingHash ? { hash: existingHash } : {}),
          replace: true,
        });
      } else if (legacyView === 'work' || legacyView === 'calendar' || legacyView === 'overview') {
        void navigate({
          to: workspacePath(slug, '/overview'),
          search: { ...(location.search as Record<string, unknown>), site: legacySiteId } as never,
          ...(existingHash ? { hash: existingHash } : {}),
          replace: true,
        });
      } else if (legacyView === 'social') {
        void navigate({
          to: workspacePath(slug, '/social'),
          search: { ...(location.search as Record<string, unknown>), site: legacySiteId } as never,
          ...(existingHash ? { hash: existingHash } : {}),
          replace: true,
        });
      } else if (legacyView === 'reports') {
        void navigate({
          to: workspacePath(slug, '/analytics'),
          search: { ...(location.search as Record<string, unknown>), site: legacySiteId } as never,
          ...(existingHash ? { hash: existingHash } : {}),
          replace: true,
        });
      }
    }
  }, [
    activeWorkspaceSlug,
    explicitSiteId,
    location.hash,
    location.pathname,
    location.search,
    navigate,
    routeWorkspaceSlug,
    workspaceId,
    workspacePathname,
  ]);

  useEffect(() => {
    if (Number.isInteger(explicitSiteId)) {
      setExpandedProductId(explicitSiteId);
    }
  }, [explicitSiteId]);

  useEffect(() => {
    if (!workspaceId || !Number.isInteger(currentSiteId)) return;
    rememberProductId(workspaceId, currentSiteId);
    setCurrentProductChoice((current) =>
      current?.workspaceId === workspaceId && current.productId === currentSiteId
        ? current
        : { workspaceId, productId: currentSiteId },
    );
  }, [currentSiteId, workspaceId]);

  useEffect(() => {
    const searchObj = (location.search ?? {}) as Record<string, unknown>;
    const billingParam = typeof searchObj.billing === 'string' ? searchObj.billing : '';
    const checkoutSessionId =
      typeof searchObj.checkoutSession === 'string' ? searchObj.checkoutSession.trim() : '';

    if (
      billingParam === 'starter' ||
      billingParam === 'pro' ||
      billingParam === 'upgrade' ||
      billingParam === 'portal' ||
      billingParam === 'canceled'
    ) {
      applyModalHash('upgrade', { replace: true });
      return;
    }

    if (billingParam === 'success') {
      applyModalHash('upgrade', { replace: true });
      if (checkoutSessionId && Number.isInteger(currentSiteId) && currentSiteId > 0) {
        void fetch(`/api/sites/${currentSiteId}/billing/confirm`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ checkoutSessionId }),
        })
          .then(async () => {
            await queryClient.invalidateQueries({ queryKey: ['workspace'] });
          })
          .catch(() => {
            // Webhook reconciliation remains the fallback if browser confirmation races.
          });
      }
    }
  }, [currentSiteId, location.search, queryClient]);

  useEffect(() => {
    if (!activeWorkspaceSlug || !routeWorkspaceSlug || !routeWorkspaceMismatch) return;
    if (!routeWorkspaceId) {
      const targetSubpath =
        workspacePathname && workspacePathname.startsWith('/') ? workspacePathname : '/overview';
      void navigate({
        to: workspacePath(activeWorkspaceSlug, targetSubpath),
        search: location.search as never,
        replace: true,
      });
      return;
    }

    let cancelled = false;
    setRouteWorkspaceError('');
    setSwitchingWorkspace(true);
    void fetch('/api/auth/organization/set-active', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: routeWorkspaceId }),
    })
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status));
        if (cancelled) return;
        queryClient.clear();
        // Workspace changes deliberately reset every tenant-scoped in-memory query.
        window.location.reload();
      })
      .catch(() => {
        if (cancelled) return;
        setRouteWorkspaceError('Could not open this workspace. Reload the page to try again.');
        setSwitchingWorkspace(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    activeWorkspaceSlug,
    navigate,
    queryClient,
    routeWorkspaceId,
    routeWorkspaceMismatch,
    routeWorkspaceSlug,
  ]);

  useEffect(() => {
    if (status !== 'anon') return;
    void navigate({
      to: '/login',
      search: {
        returnTo: authReturnTo,
        email: undefined,
        invite: undefined,
        orgInvite: undefined,
        inviteOnly: undefined,
      },
      replace: true,
    });
  }, [authReturnTo, navigate, status]);

  useEffect(() => {
    return subscribeConnectorCompletion(() => {
      void queryClient.invalidateQueries({ queryKey: ['workspace'] });
      void queryClient.invalidateQueries({ queryKey: ['identity', 'github', 'repos'] });
    });
  }, [queryClient]);

  if (
    status === 'loading' ||
    (status === 'authed' && (workspace.status === 'idle' || workspace.status === 'loading'))
  ) {
    return <AppShellLoading />;
  }
  if (status === 'anon') {
    return <AppShellLoading />;
  }
  if (workspace.status === 'onboarding') {
    return <Navigate to="/onboarding" search={{ restart: undefined }} />;
  }
  if (workspace.status === 'selection_required') {
    return <Navigate to="/select-workspace" search={{ returnTo: authReturnTo }} replace />;
  }
  if (workspace.status === 'error') {
    return (
      <AuthRouteError
        title="Workspace unavailable"
        message={
          workspace.message ||
          'We could not load your workspace. Check your connection, then try again.'
        }
        retrying={false}
        onRetry={() => window.location.reload()}
      />
    );
  }
  if (workspace.status !== 'ready') {
    return <AppShellLoading />;
  }
  if (routeWorkspaceMismatch) {
    return routeWorkspaceError ? (
      <AuthRouteError
        title="Could not open workspace"
        message={routeWorkspaceError}
        retrying={switchingWorkspace}
        onRetry={() => window.location.reload()}
      />
    ) : (
      <AppShellLoading />
    );
  }

  const onSignOut = async () => {
    setSigningOut(true);
    await signOut();
    queryClient.clear();
    // Deliberate hard reset so authenticated in-memory state cannot survive sign-out.
    window.location.href = '/login';
  };

  const onWorkspaceChange = async (organizationId: string) => {
    if (!organizationId || organizationId === workspace.workspace.id) return;
    setWorkspaceSwitchError('');
    setSwitchingWorkspace(true);
    try {
      const res = await fetch('/api/auth/organization/set-active', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const nextWorkspace = workspace.workspaces.find(
        (candidate) => candidate.id === organizationId,
      );
      queryClient.clear();
      // Tenant-scoped queries are wiped above; a client-side navigation is
      // enough - the shell re-reads the active organization from the server.
      await navigate({
        to: workspacePath(nextWorkspace?.slug ?? workspace.workspace.slug, '/overview'),
        replace: true,
      });
      // The success path must release the switch lock explicitly. Whether the
      // route-mismatch effect reloads the page is racy: the wiped workspace
      // query can refetch and converge on the NEW active org before the
      // navigation lands, in which case no mismatch is observed and no reload
      // happens - leaving every workspace menu item disabled until refresh.
      setSwitchingWorkspace(false);
    } catch {
      setWorkspaceSwitchError('Could not switch workspace. Try again.');
      setSwitchingWorkspace(false);
    }
  };

  const displayName = session.user?.name?.trim() || session.user?.email?.split('@')[0] || 'Account';
  const initials = displayName
    .split(/\s+/)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  const currentSite = Number.isInteger(currentSiteId)
    ? (sites.data?.sites.find((site) => site.id === currentSiteId) ?? currentSiteSummary.data?.site)
    : undefined;
  const currentSiteView = sitePathMatch ? canonicalSiteView(routeSiteView) : routeSiteView;
  const productSettingsActive = currentSiteView === 'settings';
  const productConnectionsActive = currentSiteView === 'integrations';
  const connectionsActive = workspaceConnectionsActive || productConnectionsActive;
  const accountSettingsActive = location.pathname.startsWith('/account');
  // All V1 Settings surfaces (/sites/:id/settings and /w/:slug/settings/*)
  // render their own self-contained V1SecondaryNavLayout, so the legacy
  // ContextualSidebar is retired across the shell.
  const settingsActive = false;
  const hasCurrentProduct = Number.isInteger(currentSiteId);
  const isProductPageContext = Boolean(sitePathMatch);
  const currentAnalyticsRange = analyticsRangeFromSearch(
    validateAnalyticsRangeSearch(location.search as Record<string, unknown>),
  );
  const canManageWorkspace =
    workspace.workspace.role === 'owner' || workspace.workspace.role === 'admin';
  const onSiteChange = (nextSiteId: string) => {
    const id = Number(nextSiteId);
    if (!Number.isInteger(id)) return;
    rememberProductId(workspaceId, id);
    setCurrentProductChoice({ workspaceId, productId: id });
    if (workspacePathname === '/settings/billing') {
      void navigate({
        to: workspacePath(workspace.workspace.slug, '/settings/billing'),
        search: { site: id },
      });
      return;
    }
    if (workspaceConfigurationActive || id === explicitSiteId) return;
    const section =
      currentSiteView ??
      (workspacePathname.startsWith('/settings/integrations')
        ? 'integrations'
        : workspacePathname.startsWith('/settings')
          ? 'settings'
          : 'inbox');
    const view = canonicalSiteView(section);
    void navigate({
      to: workspacePath(workspace.workspace.slug, `/sites/${id}/${view}`),
      search: analyticsRangeToSearch(currentAnalyticsRange),
    });
  };
  const contextSites =
    currentSite && !sites.data?.sites.some((site) => site.id === currentSite.id)
      ? [currentSite, ...(sites.data?.sites ?? [])]
      : (sites.data?.sites ?? []);
  const productContextOptions = contextSites.map((site) => ({
    value: String(site.id),
    label: site.name,
    meta: site.domain,
    group: 'Products',
    icon: (
      <SiteMark
        name={site.name}
        domain={site.domain}
        logoUrl={site.logo_url}
        size="small"
        className="arcops-kumo-context-mark"
      />
    ),
  }));
  const workspaceContextOption = {
    label: workspace.workspace.name,
    meta: `Workspace · ${sites.data?.sites.length ?? workspace.workspace.siteCount} products`,
    icon: <PortfolioMark size="small" className="arcops-kumo-context-mark" />,
  };
  if (
    hasCurrentProduct &&
    !productContextOptions.some((option) => option.value === String(currentSiteId))
  ) {
    productContextOptions.push({
      value: String(currentSiteId),
      label: 'Loading product…',
      meta: `Product ${currentSiteId}`,
      group: 'Products',
      icon: <SiteMark name="Product" size="small" className="arcops-kumo-context-mark" />,
    });
  }
  const currentProductOption =
    productContextOptions.find((option) => option.value === String(currentSiteId)) ??
    workspaceContextOption;
  const contextualSidebar: { title: string; sections: ContextualSidebarSection[] } | null =
    settingsActive
      ? {
          title: 'Settings',
          sections: [
            {
              label: 'Workspace',
              items: WORKSPACE_SETTINGS_SECTIONS.filter(
                // Billing renders under the product group; the connections hub
                // is a router (redirect/empty/ledger) with no information of
                // its own, so it keeps its URL but no navigation entry —
                // accounts are reached from product pages and breadcrumbs.
                ({ value }) => value !== 'billing' && value !== 'integrations',
              ).map(({ value, label, path }) => ({
                label: value === 'general' ? 'Workspace details' : label,
                to: workspacePath(workspace.workspace.slug, path),
                active:
                  value === 'integrations'
                    ? workspaceConnectionsActive
                    : workspaceSettingsActive &&
                      workspaceSettingsSection(workspacePathname) === value,
                Icon: WORKSPACE_SETTINGS_ICONS[value],
              })),
            },
            ...(hasCurrentProduct && canManageWorkspace
              ? [
                  {
                    label: currentSite?.name ?? 'Current Product',
                    items: [
                      {
                        label: 'Product details',
                        to: workspacePath(
                          workspace.workspace.slug,
                          `/sites/${currentSiteId}/settings`,
                        ),
                        active: currentSiteView === 'settings',
                        Icon: CubeIcon,
                      },
                      {
                        label: 'Billing',
                        to: `${workspacePath(workspace.workspace.slug, '/settings/billing')}?site=${currentSiteId}`,
                        active:
                          workspaceSettingsActive &&
                          workspaceSettingsSection(workspacePathname) === 'billing',
                        Icon: CurrencyDollarIcon,
                      },
                      {
                        label: 'Integrations',
                        to: workspacePath(
                          workspace.workspace.slug,
                          `/sites/${currentSiteId}/integrations`,
                        ),
                        active: productConnectionsActive,
                        Icon: PlugsConnectedIcon,
                      },
                    ],
                  },
                ]
              : []),
            {
              label: 'Account',
              items: [
                {
                  label: 'Account settings',
                  to: '/account',
                  active: accountSettingsActive,
                  Icon: UserIcon,
                },
              ],
            },
          ],
        }
      : null;

  const handleSelectProduct = (siteId: number) => {
    rememberProductId(workspaceId, siteId);
    setCurrentProductChoice({ workspaceId, productId: siteId });
    setExpandedProductId(siteId);
    if (
      workspacePathname === '/overview' ||
      workspacePathname === '/social' ||
      workspacePathname === '/inbox' ||
      workspacePathname === '/mail' ||
      workspacePathname === '/analytics'
    ) {
      void navigate({
        to: '.',
        search: ((prev: Record<string, unknown>) => ({
          ...prev,
          site: siteId,
        })) as never,
        replace: true,
      });
      return;
    }
    if (workspacePathname === '/products') {
      return;
    }
    const targetView =
      isProductPageContext && currentSiteView && currentSiteView !== 'inbox'
        ? currentSiteView
        : 'overview';
    void navigate({
      to: workspacePath(workspace.workspace.slug, `/sites/${siteId}/${targetView}`),
      search: analyticsRangeToSearch(currentAnalyticsRange),
    });
  };

  return (
    <WorkspaceRouteProvider
      slug={workspace.workspace.slug}
      activeSiteId={Number.isInteger(currentSiteId) ? currentSiteId : null}
      onSelectSite={handleSelectProduct}
      onOpenSettingsModal={(tab = 'general') => {
        applyModalHash(settingsModalHash(tab));
      }}
      onOpenConnectAppsModal={(slug, targetSiteId) => {
        if (targetSiteId && targetSiteId > 0) {
          setConnectAppsTargetSiteId(targetSiteId);
          if (workspaceId) {
            rememberProductId(workspaceId, targetSiteId);
            setCurrentProductChoice({ workspaceId, productId: targetSiteId });
          }
        } else {
          setConnectAppsTargetSiteId(null);
        }
        applyModalHash(connectModalHash(slug));
      }}
    >
      <LinkProvider component={WorkspaceKumoRouterLink}>
        <Sidebar.Provider defaultOpen collapsible="icon" className="arcops-kumo-shell">
          <Sidebar className="arcops-primary-sidebar">
            <Sidebar.Header className="arcops-primary-sidebar-header is-brand-top">
              <div className="arcops-sidebar-brand-row">
                <ArcopsWordmark className="arcops-sidebar-brand-logo" />
              </div>
            </Sidebar.Header>

            <Sidebar.Content className="arcops-primary-sidebar-content">
              <Sidebar.Group>
                <Sidebar.Menu className="arcops-maus-nav-menu">
                  <Sidebar.MenuButton
                    href="/overview"
                    active={
                      workspacePathname === '/overview' ||
                      (isProductPageContext && currentSiteView === 'overview')
                    }
                    icon={HouseIcon}
                  >
                    Overview
                  </Sidebar.MenuButton>
                  <Sidebar.MenuButton
                    href="/inbox"
                    active={
                      workspacePathname === '/inbox' ||
                      workspacePathname === '/mail' ||
                      (isProductPageContext &&
                        (currentSiteView === 'inbox' || currentSiteView === 'mail'))
                    }
                    icon={TrayIcon}
                  >
                    Inbox
                  </Sidebar.MenuButton>
                  <Sidebar.MenuButton
                    href="/analytics"
                    active={
                      workspacePathname === '/analytics' ||
                      (isProductPageContext && currentSiteView === 'reports')
                    }
                    icon={EvidenceIcon}
                  >
                    Analytics
                  </Sidebar.MenuButton>
                  <Sidebar.MenuButton
                    href="/social"
                    active={
                      workspacePathname === '/social' ||
                      (isProductPageContext && currentSiteView === 'social')
                    }
                    icon={PaperPlaneTiltIcon}
                  >
                    Social
                  </Sidebar.MenuButton>
                  <Sidebar.MenuButton
                    href="/products"
                    active={
                      workspacePathname === '/products' ||
                      workspacePathname === '/sites' ||
                      workspacePathname === '/sites/'
                    }
                    icon={CubeIcon}
                  >
                    Products
                  </Sidebar.MenuButton>
                  <Sidebar.MenuButton
                    href="/agents"
                    active={workspacePathname === '/agents'}
                    icon={CpuIcon}
                  >
                    Agents
                  </Sidebar.MenuButton>
                </Sidebar.Menu>
              </Sidebar.Group>
            </Sidebar.Content>

            <Sidebar.Footer className="arcops-primary-sidebar-footer">
              <button
                type="button"
                className="arcops-sidebar-plan-pill"
                data-tier={sidebarPlanTier}
                onClick={() => {
                  applyModalHash('upgrade');
                }}
              >
                <span className="arcops-sidebar-plan-pill-top">
                  <span className="arcops-sidebar-plan-pill-label">
                    {sidebarPlanTier === 'pro'
                      ? 'Ultra plan'
                      : sidebarPlanTier === 'starter'
                        ? 'Pro plan'
                        : 'Free plan'}
                  </span>
                  <span className="arcops-sidebar-plan-pill-cta">
                    {sidebarPlanTier === 'pro'
                      ? 'Billing'
                      : sidebarPlanTier === 'starter'
                        ? 'Manage'
                        : 'Upgrade'}
                  </span>
                </span>
              </button>
              <div className="arcops-kumo-account">
                <AccountMenu
                  initials={initials}
                  image={session.user?.image}
                  displayName={displayName}
                  email={session.user?.email}
                  workspaces={workspace.workspaces}
                  activeWorkspaceId={workspace.workspace.id}
                  activeWorkspaceSlug={workspace.workspace.slug}
                  currentSiteId={Number.isInteger(currentSiteId) ? currentSiteId : 0}
                  switchingWorkspace={switchingWorkspace}
                  workspaceSwitchError={workspaceSwitchError}
                  signingOut={signingOut}
                  onWorkspaceChange={(organizationId) => void onWorkspaceChange(organizationId)}
                  onSignOut={() => void onSignOut()}
                  onOpenSettings={(tab) => {
                    applyModalHash(settingsModalHash(tab));
                  }}
                />
                {hasCurrentProduct && (
                  <button
                    type="button"
                    className="arcops-sidebar-connect-pill"
                    onClick={() => applyModalHash('connect')}
                    title="Connect apps & workstation equipment"
                  >
                    <span>Connect apps</span>
                    <span className="arcops-sidebar-connect-badges" aria-hidden="true">
                      <span className="arcops-sidebar-app-tile">
                        <svg viewBox="0 0 16 16" fill="none">
                          <path
                            d="M2 4.2v7.6c0 .66.54 1.2 1.2 1.2h1.3V7.3L8 9.9l3.5-2.6V13h1.3c.66 0 1.2-.54 1.2-1.2V4.2c0-1.05-1.2-1.65-2.04-1.02L8 6.1 4.04 3.18C3.2 2.55 2 3.15 2 4.2Z"
                            fill="#EA4335"
                          />
                        </svg>
                      </span>
                      <span className="arcops-sidebar-app-tile">
                        <svg viewBox="0 0 16 16" fill="none">
                          <path
                            fillRule="evenodd"
                            clipRule="evenodd"
                            d="M8 1.5a6.5 6.5 0 0 0-2.05 12.67c.32.06.44-.14.44-.31v-1.1c-1.8.39-2.18-.87-2.18-.87-.3-.75-.72-.95-.72-.95-.59-.4.04-.39.04-.39.65.05 1 .67 1 .67.58.99 1.52.7 1.89.54.06-.42.23-.7.41-.86-1.44-.16-2.95-.72-2.95-3.2 0-.71.25-1.29.67-1.74-.07-.16-.29-.82.06-1.72 0 0 .55-.17 1.79.67a6.2 6.2 0 0 1 3.26 0c1.24-.84 1.79-.67 1.79-.67.35.9.13 1.56.06 1.72.42.45.67 1.03.67 1.74 0 2.49-1.51 3.04-2.96 3.2.23.2.44.6.44 1.21v1.8c0 .17.12.37.45.31A6.5 6.5 0 0 0 8 1.5Z"
                            fill="#181717"
                          />
                        </svg>
                      </span>
                    </span>
                  </button>
                )}
              </div>
            </Sidebar.Footer>
          </Sidebar>

          <main className="arcops-kumo-main" data-mode="dashboard">
            <header className="arcops-kumo-topbar">
              <Sidebar.Trigger className="arcops-kumo-mobile-trigger" />
              <span>
                {isProductPageContext ? (currentSite?.name ?? 'Product') : workspace.workspace.name}
              </span>
            </header>
            {contextualSidebar && (
              <ContextualSidebar
                title={contextualSidebar.title}
                sections={contextualSidebar.sections}
                mobile
              />
            )}
            <div className="arcops-kumo-frame">
              <div className="arcops-kumo-frame-stage-row">
                <div className="arcops-kumo-frame-stage-main">
                  {contextualSidebar ? (
                    <div className="arcops-kumo-frame-body">
                      <ContextualSidebar
                        title={contextualSidebar.title}
                        sections={contextualSidebar.sections}
                      />
                      <div className="arcops-kumo-frame-outlet">
                        <Outlet />
                      </div>
                    </div>
                  ) : (
                    <Outlet />
                  )}
                </div>
              </div>
            </div>
          </main>

          <GrokSettingsModal
            open={settingsModalOpen}
            initialTab={settingsModalTab}
            onTabChange={(nextTab) => applyModalHash(settingsModalHash(nextTab), { replace: true })}
            onClose={() => applyModalHash(null)}
            onOpenConnectApps={() => applyModalHash('connect')}
            workspaceId={workspaceId}
            workspaceName={workspace.workspace.name}
            workspaceSlug={workspace.workspace.slug}
            workspaceRole={workspace.workspace.role}
            siteId={Number.isInteger(currentSiteId) ? currentSiteId : 0}
            displayName={displayName}
            email={session.user?.email}
            initials={initials}
            image={session.user?.image}
            onSignOut={() => void onSignOut()}
          />
          <GrokConnectAppsModal
            open={connectAppsModalOpen}
            initialSlug={connectAppsInitialSlug}
            onSelectSlugChange={(nextSlug) => applyModalHash(connectModalHash(nextSlug))}
            onClose={() => {
              setConnectAppsTargetSiteId(null);
              applyModalHash(null);
            }}
            workspaceId={workspaceId}
            workspaceSlug={workspace.workspace.slug}
            siteId={resolveConnectAppsTargetSiteId({
              explicitTargetSiteId:
                connectAppsTargetSiteId ??
                (Number.isInteger(Number(inboxSearch.site)) && Number(inboxSearch.site) > 0
                  ? Number(inboxSearch.site)
                  : null),
              currentSiteId,
            })}
          />
        </Sidebar.Provider>
      </LinkProvider>
    </WorkspaceRouteProvider>
  );
}

type AccountWorkspace = {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  role: string;
  siteCount: number;
};

function AccountMenu({
  initials,
  image,
  displayName,
  email,
  workspaces,
  activeWorkspaceId,
  switchingWorkspace,
  workspaceSwitchError,
  signingOut,
  onWorkspaceChange,
  onSignOut,
  onOpenSettings,
}: {
  initials: string;
  image?: string | null;
  displayName: string;
  email?: string;
  workspaces: AccountWorkspace[];
  activeWorkspaceId: string;
  activeWorkspaceSlug: string;
  currentSiteId: number;
  switchingWorkspace: boolean;
  workspaceSwitchError: string;
  signingOut: boolean;
  onWorkspaceChange: (organizationId: string) => void;
  onSignOut: () => void;
  onOpenSettings: (tab: WorkspaceModalTab) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ left: number; bottom: number }>({
    left: 10,
    bottom: 58,
  });

  const updatePopoverPos = () => {
    if (!triggerRef.current || typeof window === 'undefined') return;
    const rect = triggerRef.current.getBoundingClientRect();
    setPopoverPos({
      left: Math.max(8, rect.left),
      bottom: Math.max(54, window.innerHeight - rect.top + 8),
    });
  };

  useLayoutEffect(() => {
    if (!menuOpen) return;
    updatePopoverPos();
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        (triggerRef.current && target && triggerRef.current.contains(target)) ||
        (popoverRef.current && target && popoverRef.current.contains(target))
      ) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  return (
    <div className="arcops-account-popover-root">
      <button
        ref={triggerRef}
        type="button"
        className="arcops-kumo-account-trigger"
        aria-label="Open account menu"
        aria-expanded={menuOpen}
        title={`${displayName}${email ? ` (${email})` : ''}`}
        onClick={() => {
          if (!menuOpen) updatePopoverPos();
          setMenuOpen((prev) => !prev);
        }}
      >
        <AccountAvatar image={image} initials={initials} />
      </button>

      {menuOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            className="arcops-grok-account-popover"
            role="menu"
            aria-label="Account menu"
            style={{
              position: 'fixed',
              left: `${popoverPos.left}px`,
              bottom: `${popoverPos.bottom}px`,
              zIndex: 9999,
            }}
          >
            <button
              type="button"
              role="menuitem"
              className="arcops-grok-popover-item"
              onClick={() => {
                setMenuOpen(false);
                onOpenSettings('usage');
              }}
            >
              <ChartBarIcon size={16} aria-hidden="true" />
              <span>Plan &amp; Billing</span>
              <span className="arcops-grok-popover-meta">
                Manage <CaretRightIcon size={12} aria-hidden="true" />
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="arcops-grok-popover-item"
              onClick={() => {
                setMenuOpen(false);
                onOpenSettings('members');
              }}
            >
              <UsersIcon size={16} aria-hidden="true" />
              <span>Members</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="arcops-grok-popover-item"
              onClick={() => {
                setMenuOpen(false);
                onOpenSettings('general');
              }}
            >
              <GearIcon size={16} aria-hidden="true" />
              <span>Settings</span>
            </button>

            <div className="arcops-grok-popover-sep" />

            {workspaces.length > 1 &&
              workspaces.map((workspace) => {
                const active = workspace.id === activeWorkspaceId;
                return (
                  <button
                    key={workspace.id}
                    type="button"
                    role="menuitem"
                    className="arcops-grok-popover-item"
                    disabled={switchingWorkspace}
                    onClick={() => {
                      setMenuOpen(false);
                      if (!active) onWorkspaceChange(workspace.id);
                    }}
                  >
                    <BuildingsIcon size={16} aria-hidden="true" />
                    <span>{workspace.name}</span>
                    {active && <span className="arcops-grok-popover-meta">Current</span>}
                  </button>
                );
              })}

            {workspaceSwitchError && (
              <div className="account-workspace-error" role="alert">
                {workspaceSwitchError}
              </div>
            )}

            <button
              type="button"
              role="menuitem"
              className="arcops-grok-popover-item"
              disabled={signingOut}
              onClick={() => {
                setMenuOpen(false);
                onSignOut();
              }}
            >
              <SignOutIcon size={16} aria-hidden="true" />
              <span>{signingOut ? 'Logging out…' : 'Log out'}</span>
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function ProductSubNavLink({
  id,
  view,
  current,
  Icon,
  label,
}: {
  id: number;
  view: string;
  current: string | undefined;
  Icon: PhosphorIcon;
  label: string;
}) {
  return (
    <Sidebar.MenuSubItem>
      <Sidebar.MenuSubButton href={`/sites/${id}/${view}`} active={current === view}>
        <Icon aria-hidden="true" />
        <span>{label}</span>
      </Sidebar.MenuSubButton>
    </Sidebar.MenuSubItem>
  );
}
