import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { DashboardPanel } from '@/ui/dashboard';
import { ArcopsWordmark } from '@/ui/logo';
import { apiFetch } from '@/ui/query-request';
import { signOut, useSession } from '@/ui/use-session';
import { workspacePath } from '@/ui/workspace-route';
import '@/ui/app.css';
import '@/ui/onboarding.css';

type Invitation = {
  id: string;
  email: string;
  role: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  inviterEmail: string;
  expiresAt: string;
};

export const Route = createFileRoute('/accept-invitation')({
  validateSearch: (search: Record<string, unknown>) => ({
    id: typeof search.id === 'string' && search.id ? search.id : undefined,
  }),
  component: AcceptInvitationPage,
});

function AcceptInvitationPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { status } = useSession();
  const { id } = Route.useSearch();
  const invitation = useQuery({
    queryKey: ['organization-invitation', id],
    queryFn: () =>
      apiFetch<Invitation>(`/api/auth/organization/get-invitation?id=${encodeURIComponent(id!)}`),
    enabled: status === 'authed' && Boolean(id),
    retry: false,
  });
  const accept = useMutation({
    mutationFn: () =>
      apiFetch('/api/auth/organization/accept-invitation', {
        method: 'POST',
        body: JSON.stringify({ invitationId: id }),
      }),
    onSuccess: async () => {
      if (invitation.data?.organizationId) {
        await apiFetch('/api/auth/organization/set-active', {
          method: 'POST',
          body: JSON.stringify({ organizationId: invitation.data.organizationId }),
        });
      }
      queryClient.clear();
      if (invitation.data?.organizationSlug) {
        void navigate({ to: workspacePath(invitation.data.organizationSlug, '/overview') });
      } else {
        void navigate({ to: '/overview' });
      }
    },
  });

  if (!id) return <Navigate to="/overview" />;
  if (status === 'anon') {
    return (
      <Navigate
        to="/login"
        search={{
          orgInvite: id,
          returnTo: undefined,
          email: undefined,
          invite: undefined,
          inviteOnly: undefined,
        }}
      />
    );
  }
  if (status !== 'authed' || invitation.isPending) {
    return (
      <div className="ob-account-page">
        <div className="ob-account-card" aria-busy="true">
          <ArcopsWordmark className="lg-brand" />
          <h1>Opening invitation</h1>
          <p>Checking the workspace invitation details for your account.</p>
        </div>
      </div>
    );
  }
  if (invitation.isError) {
    return (
      <div className="ob-account-page">
        <div className="ob-account-card" role="alert">
          <ArcopsWordmark className="lg-brand" />
          <h1>Invitation unavailable</h1>
          <p>
            {invitation.error instanceof Error && invitation.error.message
              ? invitation.error.message
              : 'This link may have expired, been canceled, or belong to another email address.'}
          </p>
          <button
            className="btn btn-secondary btn-block"
            type="button"
            onClick={() => void invitation.refetch()}
          >
            Try again
          </button>
          <button
            className="lg-link ob-account-link"
            type="button"
            onClick={() =>
              void signOut().then(() => {
                window.location.href = `/login?orgInvite=${encodeURIComponent(id)}`;
              })
            }
          >
            Use another account
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="lg-page">
      <div className="lg-card invitation-standalone invitation-page">
        <ArcopsWordmark className="lg-brand" />
        <DashboardPanel
          title={`Join ${invitation.data.organizationName}`}
          description={`Invited by ${invitation.data.inviterEmail}`}
        >
          <div className="invitation-card">
            <div>
              <span className="chip c-ok">Workspace invitation</span>
              <h1>{invitation.data.organizationName}</h1>
              <p>
                You will join as <strong>{invitation.data.role}</strong> using{' '}
                {invitation.data.email}.
              </p>
              <small>Expires {new Date(invitation.data.expiresAt).toLocaleString()}</small>
            </div>
            <button
              className="btn btn-primary"
              type="button"
              onClick={() => accept.mutate()}
              disabled={accept.isPending}
            >
              {accept.isPending ? 'Joining…' : 'Accept invitation'}
            </button>
          </div>
          {accept.isError && (
            <div className="form-error invitation-error">{accept.error.message}</div>
          )}
        </DashboardPanel>
      </div>
    </div>
  );
}
