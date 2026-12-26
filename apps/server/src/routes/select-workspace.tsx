import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import {
  authContinueHref,
  loginHref,
  normalizeAuthReturnTo,
  readyWorkspaceDestination,
  selectedWorkspaceReturnTo,
} from '@/lib/auth-routing';
import { sessionQueryOptions, workspaceQueryOptions } from '@/ui/query-options';
import { AuthRouteError, AuthRouteFrame, AuthRouteLoading } from '@/ui/auth-route-state';
import { signOut } from '@/ui/use-session';
import '@/ui/app.css';
import '@/ui/onboarding.css';

type SelectWorkspaceSearch = {
  returnTo?: string;
};

export const Route = createFileRoute('/select-workspace')({
  validateSearch: (search: Record<string, unknown>): SelectWorkspaceSearch => ({
    returnTo: normalizeAuthReturnTo(search.returnTo),
  }),
  component: SelectWorkspacePage,
});

function SelectWorkspaceFullPageRedirect({ href }: { href: string }) {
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

function SelectWorkspacePage() {
  const { returnTo } = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [error, setError] = useState('');
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const session = useQuery({
    ...sessionQueryOptions(),
    staleTime: 0,
  });
  const workspace = useQuery({
    ...workspaceQueryOptions(),
    enabled: Boolean(session.data?.user),
    staleTime: 0,
  });

  if (session.isPending || (session.isFetching && !session.isError)) {
    return (
      <AuthRouteLoading
        title="Choose your workspace"
        description="Loading the workspaces available to your account."
        workspaceRows={2}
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
          email: undefined,
          invite: undefined,
          orgInvite: undefined,
          inviteOnly: undefined,
        }}
        replace
      />
    );
  }
  if (workspace.isPending || (workspace.isFetching && !workspace.isError)) {
    return (
      <AuthRouteLoading
        title="Choose your workspace"
        description="Loading the workspaces available to your account."
        workspaceRows={2}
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
    if (returnTo === '/onboarding' || returnTo?.startsWith('/onboarding?')) {
      return <Navigate to={returnTo} replace />;
    }
    return <Navigate to="/onboarding" search={{ restart: undefined, returnTo }} replace />;
  }
  if (workspace.data.status === 'ready') {
    if (!returnTo) {
      return (
        <Navigate
          to="/auth/continue"
          search={{ returnTo: undefined, orgInvite: undefined }}
          replace
        />
      );
    }
    const readyDest = readyWorkspaceDestination({
      activeWorkspace: workspace.data.workspace,
      workspaces: workspace.data.workspaces,
      returnTo,
    });
    if (readyDest.startsWith('/oauth/')) {
      return <SelectWorkspaceFullPageRedirect href={readyDest} />;
    }
    return <Navigate to={readyDest} replace />;
  }
  const availableWorkspaces = workspace.data.workspaces;

  const useAnotherAccount = async () => {
    if (signingOut || selectingId) return;
    setSigningOut(true);
    await signOut();
    queryClient.clear();
    // Sign-out is an identity boundary; reload so no authenticated cache survives.
    window.location.replace(loginHref(returnTo));
  };

  const selectWorkspace = async (organizationId: string) => {
    if (selectingId) return;
    const selected = availableWorkspaces.find((candidate) => candidate.id === organizationId);
    if (!selected) {
      setError('The selected workspace is no longer available. Try again.');
      return;
    }

    setError('');
    setSelectingId(organizationId);
    try {
      const response = await fetch('/api/auth/organization/set-active', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organizationId }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        message?: string;
        error?: { message?: string };
      };
      if (!response.ok) {
        setError(data.error?.message || data.message || 'Could not select this workspace.');
        return;
      }

      const destination =
        selectedWorkspaceReturnTo({
          selectedWorkspace: selected,
          returnTo,
        }) ?? authContinueHref();
      queryClient.clear();
      if (destination.startsWith('/oauth/')) {
        window.location.replace(destination);
        return;
      }
      await navigate({ to: destination, replace: true });
    } catch {
      setError('Network error. Check your connection and try again.');
    } finally {
      setSelectingId(null);
    }
  };

  return (
    <AuthRouteFrame
      title="Choose your workspace"
      description="Arcops keeps each workspace and its product data isolated."
    >
      {error && (
        <div className="lg-banner" role="alert">
          {error}
        </div>
      )}
      <div className="ob-workspaces" role="list" aria-label="Available workspaces">
        {availableWorkspaces.map((item) => {
          const selecting = selectingId === item.id;
          return (
            <button
              className="ob-workspace"
              type="button"
              role="listitem"
              key={item.id}
              onClick={() => void selectWorkspace(item.id)}
              disabled={selectingId !== null || signingOut}
            >
              <span className="ob-workspace-mark" aria-hidden="true">
                {item.name.trim().charAt(0).toUpperCase()}
              </span>
              <span className="ob-workspace-copy">
                <strong>{item.name}</strong>
                <span>
                  {item.siteCount} {item.siteCount === 1 ? 'product' : 'products'} · {item.role}
                </span>
              </span>
              <span className="ob-workspace-action">
                {selecting ? <span className="spin" /> : 'Continue'}
              </span>
            </button>
          );
        })}
      </div>
      <button
        className="lg-link ob-account-link"
        type="button"
        onClick={() => void useAnotherAccount()}
        disabled={signingOut || selectingId !== null}
      >
        {signingOut ? 'Signing out…' : 'Use another account'}
      </button>
    </AuthRouteFrame>
  );
}
