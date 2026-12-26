import { createContext, forwardRef, useContext, useEffect, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import type { LinkComponentProps } from '@cloudflare/kumo/utils';

import { workspaceLegacyDestination, workspacePath } from '@/lib/workspace-path';
import { useWorkspace } from '@/ui/use-session';

export { workspacePath } from '@/lib/workspace-path';

const WORKSPACE_PATH_PREFIXES = [
  '/overview',
  '/mail',
  '/inbox',
  '/analytics',
  '/social',
  '/products',
  '/agents',
  '/sites',
  '/settings',
] as const;
export type WorkspaceModalTab = 'general' | 'members' | 'usage' | 'api';

type WorkspaceRouteContextValue = {
  slug: string | null;
  activeSiteId: number | null;
  onSelectSite?: (siteId: number) => void;
  onOpenSettingsModal?: (tab?: WorkspaceModalTab) => void;
  onOpenConnectAppsModal?: (slug?: string, targetSiteId?: number) => void;
};

const WorkspaceSlugContext = createContext<WorkspaceRouteContextValue>({
  slug: null,
  activeSiteId: null,
});

export function workspaceHref(slug: string | null, href: string): string {
  if (!slug || href.startsWith('/w/')) return href;
  if (
    !WORKSPACE_PATH_PREFIXES.some(
      (prefix) => href === prefix || href.startsWith(`${prefix}/`) || href.startsWith(`${prefix}?`),
    )
  ) {
    return href;
  }
  return workspacePath(slug, href);
}

export function WorkspaceRouteProvider({
  slug,
  activeSiteId = null,
  onSelectSite,
  onOpenSettingsModal,
  onOpenConnectAppsModal,
  children,
}: {
  slug: string;
  activeSiteId?: number | null;
  onSelectSite?: (siteId: number) => void;
  onOpenSettingsModal?: (tab?: WorkspaceModalTab) => void;
  onOpenConnectAppsModal?: (slug?: string, targetSiteId?: number) => void;
  children: ReactNode;
}) {
  return (
    <WorkspaceSlugContext.Provider
      value={{
        slug,
        activeSiteId,
        onSelectSite,
        onOpenSettingsModal,
        onOpenConnectAppsModal,
      }}
    >
      {children}
    </WorkspaceSlugContext.Provider>
  );
}

export function useWorkspaceRoute() {
  const ctx = useContext(WorkspaceSlugContext);
  const navigate = useNavigate();
  return {
    slug: ctx.slug,
    activeSiteId: ctx.activeSiteId,
    onSelectSite: ctx.onSelectSite,
    onOpenSettingsModal: ctx.onOpenSettingsModal,
    onOpenConnectAppsModal: ctx.onOpenConnectAppsModal,
    onNavigateSiteView: (siteId: number, view: string) => {
      if (siteId > 0) ctx.onSelectSite?.(siteId);
      if (view === 'integrations') {
        ctx.onOpenConnectAppsModal?.();
        return;
      }
      if (view === 'billing') {
        ctx.onOpenSettingsModal?.('usage');
        return;
      }
      const flatMap: Record<string, string> = {
        overview: '/overview',
        mika: '/inbox',
        inbox: '/inbox',
        mail: '/inbox',
        work: '/overview',
        tasks: '/overview',
        social: '/social',
        reports: '/analytics',
        analytics: '/analytics',
        sites: '/products',
        products: '/products',
      };
      const target = flatMap[view] ?? '/overview';
      void navigate({
        to: workspaceHref(ctx.slug, target),
        ...(target === '/overview' ||
        target === '/social' ||
        target === '/inbox' ||
        target === '/analytics'
          ? { search: { site: siteId } as never }
          : {}),
      });
    },
    path: (href: string) => workspaceHref(ctx.slug, href),
  };
}

export const WorkspaceKumoRouterLink = forwardRef<HTMLAnchorElement, LinkComponentProps>(
  ({ href, to: _legacyTo, ...props }, ref) => {
    const route = useWorkspaceRoute();
    return <Link ref={ref} to={route.path(href ?? '/overview')} {...props} />;
  },
);
WorkspaceKumoRouterLink.displayName = 'WorkspaceKumoRouterLink';

export function WorkspaceLegacyRedirect({ path }: { path?: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const workspace = useWorkspace(true);
  const destination =
    workspace.status === 'ready'
      ? workspaceLegacyDestination(workspace.workspace.slug, path ?? location.pathname)
      : null;

  useEffect(() => {
    if (!destination || destination === location.pathname) return;
    void navigate({
      to: destination,
      search: location.search,
      replace: true,
    });
  }, [destination, location.pathname, location.search, navigate]);

  return <div className="state">Opening workspace…</div>;
}
