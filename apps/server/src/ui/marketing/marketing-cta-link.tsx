import { Link } from '@tanstack/react-router';

import { useSession, useWorkspace } from '@/ui/use-session';
import { workspacePath } from '@/ui/workspace-route';

const emptyLoginSearch = {
  email: undefined,
  invite: undefined,
  orgInvite: undefined,
  inviteOnly: undefined,
} as const;

export function MarketingCtaLink({
  className,
  loggedInLabel = 'Open workspace',
  loggedOutLabel,
}: {
  className: string;
  loggedInLabel?: string;
  loggedOutLabel: string;
}) {
  const { status } = useSession({ optional: true });
  const workspace = useWorkspace(status === 'authed');

  if (status !== 'authed') {
    return (
      <Link to="/login" search={emptyLoginSearch} className={className}>
        {loggedOutLabel}
      </Link>
    );
  }

  const dashboardPath =
    workspace.status === 'ready'
      ? workspacePath(workspace.workspace.slug, '/overview')
      : workspace.status === 'onboarding' || workspace.status === 'selection_required'
        ? '/onboarding'
        : '/overview';

  return (
    <Link to={dashboardPath} className={className}>
      {loggedInLabel}
    </Link>
  );
}
