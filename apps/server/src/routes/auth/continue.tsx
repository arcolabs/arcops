import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Navigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';

import { normalizeAuthReturnTo, readyWorkspaceDestination } from '@/lib/auth-routing';
import {
  type ShareAttributionParams,
  clearShareAttribution,
  extractShareAttribution,
  extractShareAttributionFromPath,
  hasShareAttribution,
  mergeShareAttribution,
  mergeShareAttributionIntoReturnTo,
  persistShareAttribution,
  readShareAttribution,
  recordShareReportConversion,
} from '@/lib/share-attribution';
import { sessionQueryOptions, workspaceQueryOptions } from '@/ui/query-options';
import { AuthRouteError, AuthRouteLoading } from '@/ui/auth-route-state';
import '@/ui/app.css';
import '@/ui/onboarding.css';

type AuthContinueSearch = ShareAttributionParams & {
  returnTo?: string;
  orgInvite?: string;
};

export const Route = createFileRoute('/auth/continue')({
  validateSearch: (search: Record<string, unknown>): AuthContinueSearch => ({
    ...extractShareAttribution(search),
    returnTo: normalizeAuthReturnTo(search.returnTo),
    orgInvite:
      typeof search.orgInvite === 'string' && search.orgInvite ? search.orgInvite : undefined,
  }),
  component: AuthContinuePage,
});

function FullPageRedirect({ href }: { href: string }) {
  useEffect(() => {
    window.location.replace(href);
  }, [href]);
  return (
    <AuthRouteLoading
      title="Continuing to Arcops"
      description="Returning to your authorization request."
    />
  );
}

function AuthContinuePage() {
  const search = Route.useSearch();
  const { returnTo: requestedReturnTo, orgInvite } = search;
  const searchShare = useMemo(
    () => extractShareAttribution(search as Record<string, unknown>),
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
  const urlShare = useMemo(
    () => mergeShareAttribution(searchShare, extractShareAttributionFromPath(requestedReturnTo)),
    [requestedReturnTo, searchShare],
  );
  const [storedShare, setStoredShare] = useState<ShareAttributionParams>({});
  const [conversionFlushed, setConversionFlushed] = useState(false);

  useEffect(() => {
    setStoredShare(readShareAttribution());
    persistShareAttribution(searchShare);
  }, [searchShare]);

  const activeShare = mergeShareAttribution(searchShare, storedShare);
  const returnTo = mergeShareAttributionIntoReturnTo(requestedReturnTo, urlShare);
  const carryShare = !returnTo && hasShareAttribution(searchShare) ? searchShare : {};
  const session = useQuery({
    ...sessionQueryOptions(),
    staleTime: 0,
  });
  // Deliberately not gated on the session query: /api/auth/workspace reads the
  // session cookie off the request itself, so waiting for the client-side
  // session answer only added a sequential round trip to every bare
  // /auth/continue entry (the default post-login path, where there is no
  // returnTo to short-circuit the chain). Render order below still lets the
  // session decide, so an anonymous visitor costs one wasted 401 instead.
  const workspace = useQuery({
    ...workspaceQueryOptions(),
    enabled: !orgInvite,
    staleTime: 0,
  });

  const readyTargetOnboarding = Boolean(returnTo?.startsWith('/onboarding?'));
  const readyUser = session.data?.user ?? null;
  const readyWorkspace = workspace.data?.status === 'ready' ? workspace.data.workspace : null;

  useEffect(() => {
    if (!readyUser || !readyWorkspace || readyTargetOnboarding) return;
    if (hasShareAttribution(urlShare)) {
      recordShareReportConversion({
        userId: readyUser.id ?? null,
        email: readyUser.email ?? null,
        workspaceId: readyWorkspace.id,
        workspaceSlug: readyWorkspace.slug,
        attribution: urlShare,
        allowStorageFallback: false,
      });
    } else {
      // Returning user signing in without explicit share params must not inherit stale storage.
      clearShareAttribution();
    }
    setConversionFlushed(true);
  }, [readyTargetOnboarding, readyUser, readyWorkspace, urlShare]);

  if (session.isPending || (session.isFetching && !session.isError)) {
    return (
      <AuthRouteLoading
        title="Opening Arcops"
        description="Checking your account before opening the right workspace."
      />
    );
  }
  if (session.isError) {
    return (
      <AuthRouteError
        title="Could not verify your session"
        message="Check your connection, then try again."
        retrying={session.isFetching}
        onRetry={() => void session.refetch()}
      />
    );
  }
  if (!session.data?.user) {
    return (
      <Navigate
        to="/login"
        search={{
          returnTo,
          orgInvite,
          ...carryShare,
          email: undefined,
          invite: undefined,
          inviteOnly: undefined,
        }}
        replace
      />
    );
  }
  if (orgInvite) {
    return <Navigate to="/accept-invitation" search={{ id: orgInvite }} replace />;
  }
  if (workspace.isPending || (workspace.isFetching && !workspace.isError)) {
    return (
      <AuthRouteLoading
        title="Opening Arcops"
        description="Finding the workspace that matches your account."
      />
    );
  }
  if (workspace.isError) {
    return (
      <AuthRouteError
        title="Workspace unavailable"
        message="We could not load your workspaces. Check your connection, then try again."
        retrying={workspace.isFetching}
        onRetry={() => void workspace.refetch()}
      />
    );
  }
  if (workspace.data.status === 'onboarding') {
    // A returnTo that targets onboarding (e.g. the marketing website prompt's
    // /onboarding?website=… or /onboarding?plan=… handoff) must survive this
    // redirect so the entered domain or plan intent is preserved.
    if (returnTo === '/onboarding' || returnTo?.startsWith('/onboarding?')) {
      return <Navigate to={returnTo} replace />;
    }
    return (
      <Navigate
        to="/onboarding"
        search={{ restart: undefined, returnTo, ...activeShare }}
        replace
      />
    );
  }
  if (workspace.data.status === 'selection_required') {
    return <Navigate to="/select-workspace" search={{ returnTo }} replace />;
  }

  // If the user came from the marketing website prompt (/onboarding?website=…)
  // or pricing page (/onboarding?plan=…), forward through /onboarding so the
  // website or billing intent is applied before landing in Workspace Overview.
  if (returnTo?.startsWith('/onboarding?')) {
    return <Navigate to={returnTo} replace />;
  }

  if (!conversionFlushed) {
    return (
      <AuthRouteLoading
        title="Opening Arcops"
        description="Finishing sign-in and opening your workspace."
      />
    );
  }

  const destination = readyWorkspaceDestination({
    activeWorkspace: workspace.data.workspace,
    workspaces: workspace.data.workspaces,
    returnTo,
  });
  if (returnTo) {
    if (destination.startsWith('/oauth/')) {
      return <FullPageRedirect href={destination} />;
    }
    return <Navigate to={destination} replace />;
  }

  return (
    <Navigate
      to="/w/$workspaceSlug/overview"
      params={{ workspaceSlug: workspace.data.workspace.slug }}
      search={{ site: undefined, provider: undefined, billing: undefined }}
      replace
    />
  );
}
