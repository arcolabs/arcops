import { createFileRoute, Outlet } from '@tanstack/react-router';

export const Route = createFileRoute('/_app/sites')({
  component: LegacySitesLayout,
});

function LegacySitesLayout() {
  return <Outlet />;
}
