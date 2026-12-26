import { createFileRoute } from '@tanstack/react-router';

import { AccountSettings } from '@/ui/account-settings';
import { DashboardPageHeader } from '@/ui/dashboard';

export const Route = createFileRoute('/_app/account')({
  component: AccountSettingsPage,
});

function AccountSettingsPage() {
  return (
    <div className="arcops-kumo-content arcops-workspace-settings account-settings-content">
      <DashboardPageHeader
        title="Account"
        description="Manage your personal identity and sign-in methods across Arcops workspaces."
      />
      <div className="workspace-settings-main">
        <AccountSettings />
      </div>
    </div>
  );
}
