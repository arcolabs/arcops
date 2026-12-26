import { createFileRoute } from '@tanstack/react-router';

import { WorkspaceLegacyRedirect } from '@/ui/workspace-route';

export const Route = createFileRoute('/_app/inbox')({
  component: InboxLegacyRedirect,
});

function InboxLegacyRedirect() {
  return <WorkspaceLegacyRedirect />;
}
