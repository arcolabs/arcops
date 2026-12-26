import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, Navigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';

import { loginHref, normalizeAuthReturnTo } from '@/lib/auth-routing';
import {
  type ShareAttributionParams,
  extractShareAttribution,
  mergeShareAttributionIntoReturnTo,
  persistShareAttribution,
  recordShareReportConversion,
} from '@/lib/share-attribution';
import { AppShellLoading } from '@/ui/loading-states';
import { ArcopsWordmark } from '@/ui/logo';
import { workspaceQueryOptions, type Workspace, type WorkspaceResponse } from '@/ui/query-options';
import { rememberProductId } from '@/ui/product-selection';
import { normalizeSiteDomain } from '@/ui/sites';
import { signOut, useSession, useWorkspace } from '@/ui/use-session';
import '@/ui/app.css';
import '@/ui/onboarding.css';

type OnboardingSearch = ShareAttributionParams & {
  restart?: true;
  audit?: true;
  site?: number;
  preview?: string;
  website?: string;
  plan?: 'cloud_free' | 'starter_v2' | 'growth_v2' | 'studio_v2' | 'starter' | 'pro';
  interval?: 'month' | 'year';
  returnTo?: string;
};

function deriveProductNameFromDomain(domain: string): string {
  const host = domain.split('/')[0]?.replace(/^www\./i, '') ?? domain;
  const base = host.split('.')[0] || host;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

async function findWorkspaceSiteByDomain(domain: string): Promise<number | undefined> {
  const sitesRes = await fetch('/api/sites', { credentials: 'include' });
  if (!sitesRes.ok) return undefined;
  const payload = (await sitesRes.json().catch(() => ({}))) as {
    sites?: Array<{ id?: number; domain?: string }>;
  };
  const match = payload.sites?.find(
    (site) => typeof site.domain === 'string' && normalizeSiteDomain(site.domain) === domain,
  );
  return typeof match?.id === 'number' && match.id > 0 ? match.id : undefined;
}

export const Route = createFileRoute('/onboarding')({
  validateSearch: (search: Record<string, unknown>): OnboardingSearch => {
    const plan =
      search.plan === 'cloud_free' ||
      search.plan === 'starter_v2' ||
      search.plan === 'growth_v2' ||
      search.plan === 'studio_v2' ||
      search.plan === 'starter' ||
      search.plan === 'pro'
        ? search.plan
        : undefined;
    const interval =
      search.interval === 'year' || search.interval === 'month' ? search.interval : undefined;
    return {
      ...extractShareAttribution(search),
      restart: undefined,
      audit:
        search.audit === true || search.audit === '1' || search.audit === 'true' ? true : undefined,
      site: positiveInteger(search.site),
      preview: undefined,
      website:
        typeof search.website === 'string' && search.website.length <= 255
          ? search.website
          : undefined,
      plan,
      interval,
      returnTo: normalizeAuthReturnTo(search.returnTo),
    };
  },
  component: OnboardingPage,
});

function OnboardingPage() {
  const search = Route.useSearch();
  const shareAttribution = useMemo(
    () =>
      extractShareAttribution({
        share_id: search.share_id,
        share_domain: search.share_domain,
        utm_source: search.utm_source,
        utm_medium: search.utm_medium,
        utm_campaign: search.utm_campaign,
        utm_content: search.utm_content,
        utm_term: search.utm_term,
      }),
    [
      search.share_id,
      search.share_domain,
      search.utm_source,
      search.utm_medium,
      search.utm_campaign,
      search.utm_content,
      search.utm_term,
    ],
  );
  const location = useRouterState({ select: (state) => state.location });
  const authReturnTo = mergeShareAttributionIntoReturnTo(
    normalizeAuthReturnTo(location.href),
    shareAttribution,
  );
  const queryClient = useQueryClient();
  const sessionState = useSession();
  const workspace = useWorkspace(sessionState.status === 'authed');
  const [signingOut, setSigningOut] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapping, setBootstrapping] = useState(false);
  const [bootstrappedSiteId, setBootstrappedSiteId] = useState<number | undefined>(search.site);
  const [readyConversionFlushed, setReadyConversionFlushed] = useState(false);
  const bootstrapAttempted = useRef(false);

  useEffect(() => {
    persistShareAttribution(shareAttribution);
  }, [shareAttribution]);

  useEffect(() => {
    if (typeof window === 'undefined' || !search.interval) return;
    try {
      window.sessionStorage.setItem('arcops.pendingBillingInterval', search.interval);
    } catch {
      // Ignore storage quota errors.
    }
  }, [search.interval]);

  const activeWorkspace = workspace.status === 'ready' ? workspace.workspace : null;
  const workspaces = workspace.status === 'ready' ? workspace.workspaces : [];
  const sessionUserId =
    sessionState.status === 'authed' ? (sessionState.session.user?.id ?? null) : null;
  const sessionUserEmail =
    sessionState.status === 'authed' ? (sessionState.session.user?.email ?? null) : null;
  const userName =
    sessionState.status === 'authed'
      ? sessionState.session.user?.name?.trim() ||
        sessionState.session.user?.email?.split('@')[0] ||
        'Founder'
      : 'Founder';

  const handleWorkspaceCreated = (created: Workspace) => {
    queryClient.setQueryData<WorkspaceResponse>(workspaceQueryOptions().queryKey, {
      status: 'ready',
      workspace: created,
      workspaces: workspaces.length > 0 ? [...workspaces, created] : [created],
    });
  };

  const cleanWebsite = search.website ? normalizeSiteDomain(search.website) : '';
  const needsWorkspace = workspace.status === 'onboarding';
  const needsInitialSite =
    Boolean(cleanWebsite) &&
    (needsWorkspace ||
      (workspace.status === 'ready' &&
        (workspace.workspace.siteCount === 0 || search.audit === true)));
  const willBootstrap =
    sessionState.status === 'authed' &&
    (workspace.status === 'onboarding' || workspace.status === 'ready') &&
    !bootstrapAttempted.current &&
    (needsWorkspace || needsInitialSite);

  // Auto-provision the default workspace (and optional initial website from the
  // marketing prompt) so new users land directly on the workspace overview.
  useEffect(() => {
    if (!willBootstrap) return;

    bootstrapAttempted.current = true;
    setBootstrapping(true);
    setBootstrapError(null);

    void (async () => {
      try {
        let targetWorkspace = activeWorkspace;
        if (!targetWorkspace) {
          const defaultWsName = `${userName.split(/\s+/)[0] || 'My'}'s Workspace`.slice(0, 60);
          const res = await fetch('/api/auth/workspace', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: defaultWsName }),
          });
          const data = (await res.json().catch(() => ({}))) as {
            workspace?: Workspace;
            error?: { message?: string };
          };
          if (!res.ok || !data.workspace) {
            throw new Error(data.error?.message || 'Could not initialize your workspace.');
          }
          targetWorkspace = data.workspace;
          handleWorkspaceCreated(data.workspace);
        }

        let resolvedSiteId = search.site;
        let createdNewSite = false;

        if (cleanWebsite && (targetWorkspace.siteCount === 0 || search.audit === true)) {
          resolvedSiteId =
            targetWorkspace.siteCount > 0
              ? await findWorkspaceSiteByDomain(cleanWebsite)
              : undefined;

          if (!resolvedSiteId) {
            const siteName = deriveProductNameFromDomain(cleanWebsite);
            const siteRes = await fetch('/api/sites', {
              method: 'POST',
              credentials: 'include',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: siteName, domain: cleanWebsite, auto_inspect: true }),
            });
            const siteData = (await siteRes.json().catch(() => ({}))) as {
              site?: { id: number };
              error?: string | { message?: string };
            };
            if (siteRes.ok && siteData.site?.id) {
              resolvedSiteId = siteData.site.id;
              createdNewSite = true;
            } else if (siteRes.status === 409) {
              resolvedSiteId = await findWorkspaceSiteByDomain(cleanWebsite);
              if (!resolvedSiteId) {
                throw new Error('Could not find this product in your workspace.');
              }
            } else {
              const apiError =
                typeof siteData.error === 'string' ? siteData.error : siteData.error?.message;
              throw new Error(apiError || 'Could not add this product to your workspace.');
            }
          }

          if (resolvedSiteId) {
            setBootstrappedSiteId(resolvedSiteId);
            rememberProductId(targetWorkspace.id, resolvedSiteId);
            if (typeof window !== 'undefined') {
              try {
                window.sessionStorage.setItem(`arcops.autoAudit.${resolvedSiteId}`, '1');
              } catch {
                // Ignore storage quota errors.
              }
            }
            if (createdNewSite) {
              const updatedWs: Workspace = {
                ...targetWorkspace,
                siteCount: Math.max(1, targetWorkspace.siteCount + 1),
              };
              handleWorkspaceCreated(updatedWs);
              await queryClient.invalidateQueries({
                queryKey: ['workspace', targetWorkspace.id, 'sites'],
              });
            }
          }
        }

        recordShareReportConversion({
          userId: sessionUserId,
          email: sessionUserEmail,
          workspaceId: targetWorkspace.id,
          workspaceSlug: targetWorkspace.slug,
          siteId: resolvedSiteId ?? null,
          websiteDomain: cleanWebsite || shareAttribution.share_domain || null,
          createdSite: createdNewSite,
          attribution: shareAttribution,
          allowStorageFallback: false,
        });
        setReadyConversionFlushed(true);
      } catch (err) {
        setBootstrapError(
          err instanceof Error ? err.message : 'Could not finish setting up your workspace.',
        );
      } finally {
        setBootstrapping(false);
      }
    })();
  }, [
    activeWorkspace,
    cleanWebsite,
    queryClient,
    search.audit,
    search.site,
    sessionUserEmail,
    sessionUserId,
    shareAttribution,
    userName,
    willBootstrap,
  ]);

  useEffect(() => {
    if (
      sessionState.status !== 'authed' ||
      !activeWorkspace ||
      willBootstrap ||
      bootstrapping ||
      Boolean(bootstrapError)
    ) {
      return;
    }
    recordShareReportConversion({
      userId: sessionUserId,
      email: sessionUserEmail,
      workspaceId: activeWorkspace.id,
      workspaceSlug: activeWorkspace.slug,
      siteId: bootstrappedSiteId ?? search.site ?? null,
      websiteDomain: cleanWebsite || shareAttribution.share_domain || null,
      createdSite: false,
      attribution: shareAttribution,
      allowStorageFallback: false,
    });
    setReadyConversionFlushed(true);
  }, [
    activeWorkspace,
    bootstrapError,
    bootstrappedSiteId,
    bootstrapping,
    cleanWebsite,
    search.site,
    sessionState.status,
    sessionUserEmail,
    sessionUserId,
    shareAttribution,
    willBootstrap,
  ]);

  if (
    sessionState.status === 'loading' ||
    (sessionState.status === 'authed' &&
      (workspace.status === 'idle' || workspace.status === 'loading')) ||
    willBootstrap ||
    bootstrapping ||
    (!bootstrapError &&
      sessionState.status === 'authed' &&
      Boolean(activeWorkspace) &&
      !readyConversionFlushed)
  ) {
    return <AppShellLoading />;
  }
  if (sessionState.status === 'anon') {
    return (
      <Navigate
        to="/login"
        search={{
          returnTo: authReturnTo,
          email: undefined,
          invite: undefined,
          orgInvite: undefined,
          inviteOnly: undefined,
        }}
        replace
      />
    );
  }

  const useAnotherAccount = async () => {
    if (signingOut) return;
    setSigningOut(true);
    await signOut();
    queryClient.clear();
    // Sign-out is an identity boundary; reload so no authenticated cache survives.
    window.location.replace(loginHref(authReturnTo));
  };

  if (workspace.status === 'selection_required') {
    return <Navigate to="/select-workspace" search={{ returnTo: authReturnTo }} replace />;
  }

  if (workspace.status === 'error' || bootstrapError) {
    return (
      <div className="ob-account-page">
        <div className="ob-account-card">
          <ArcopsWordmark className="lg-brand" />
          <h1>
            {bootstrapError && activeWorkspace ? 'Could not add product' : 'Workspace unavailable'}
          </h1>
          <p>{bootstrapError || (workspace.status === 'error' ? workspace.message : '')}</p>
          <button
            className="btn btn-secondary btn-block"
            type="button"
            onClick={() => window.location.reload()}
          >
            Try again
          </button>
          {bootstrapError && activeWorkspace && (
            <Link
              className="lg-link ob-account-link"
              to="/w/$workspaceSlug/overview"
              params={{ workspaceSlug: activeWorkspace.slug }}
              search={{ site: undefined, provider: undefined, billing: undefined }}
            >
              Back to workspace
            </Link>
          )}
          <button
            className="lg-link ob-account-link"
            type="button"
            onClick={() => void useAnotherAccount()}
          >
            Use another account
          </button>
        </div>
      </div>
    );
  }

  if (activeWorkspace) {
    if (
      search.returnTo &&
      search.returnTo !== '/onboarding' &&
      !search.returnTo.startsWith('/onboarding?')
    ) {
      if (search.returnTo.startsWith('/oauth/')) {
        return <OnboardingFullPageRedirect href={search.returnTo} />;
      }
      return <Navigate to={search.returnTo} replace />;
    }
    const billingPlan: 'starter' | 'pro' | 'starter_v2' | 'growth_v2' | 'studio_v2' | undefined =
      search.plan === 'starter' ||
      search.plan === 'pro' ||
      search.plan === 'starter_v2' ||
      search.plan === 'growth_v2' ||
      search.plan === 'studio_v2'
        ? search.plan
        : undefined;
    return (
      <Navigate
        to="/w/$workspaceSlug/overview"
        params={{ workspaceSlug: activeWorkspace.slug }}
        search={{
          site: bootstrappedSiteId ?? search.site,
          provider: undefined,
          billing: billingPlan,
        }}
        replace
      />
    );
  }

  return <AppShellLoading />;
}

function OnboardingFullPageRedirect({ href }: { href: string }) {
  useEffect(() => {
    window.location.replace(href);
  }, [href]);
  return <AppShellLoading />;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}
