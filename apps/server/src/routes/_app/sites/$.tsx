import { createFileRoute } from '@tanstack/react-router';

import { WorkspaceLegacyRedirect } from '@/ui/workspace-route';

export const Route = createFileRoute('/_app/sites/$')({
  component: SitesLegacyRedirect,
});

function SitesLegacyRedirect() {
  return <WorkspaceLegacyRedirect />;
}
