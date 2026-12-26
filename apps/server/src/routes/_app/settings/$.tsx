import { createFileRoute } from '@tanstack/react-router';

import { WorkspaceLegacyRedirect } from '@/ui/workspace-route';

export const Route = createFileRoute('/_app/settings/$')({
  component: SettingsLegacyRedirect,
});

function SettingsLegacyRedirect() {
  return <WorkspaceLegacyRedirect />;
}
