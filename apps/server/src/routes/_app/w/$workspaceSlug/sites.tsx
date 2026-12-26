import { createFileRoute, Outlet } from '@tanstack/react-router';

export const Route = createFileRoute('/_app/w/$workspaceSlug/sites')({
  component: SitesLayout,
});

function SitesLayout() {
  return <Outlet />;
}
