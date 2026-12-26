import { createFileRoute } from '@tanstack/react-router';

import { WorkspaceLegacyRedirect } from '@/ui/workspace-route';

export const Route = createFileRoute('/_app/overview')({
  component: OverviewLegacyRedirect,
});

function OverviewLegacyRedirect() {
  return <WorkspaceLegacyRedirect path="/overview" />;
}
