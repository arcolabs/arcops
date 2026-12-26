import { createFileRoute, Navigate } from '@tanstack/react-router';

export const Route = createFileRoute('/_app/w/$workspaceSlug/settings/')({
  component: SettingsIndex,
});

function SettingsIndex() {
  const { workspaceSlug } = Route.useParams();
  return (
    <Navigate
      to="/w/$workspaceSlug/settings/$section"
      params={{ workspaceSlug, section: 'general' }}
      replace
    />
  );
}
