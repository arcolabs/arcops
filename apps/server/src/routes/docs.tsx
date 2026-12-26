import { createFileRoute, Outlet } from '@tanstack/react-router';

import { DocsLayout } from '@/ui/docs/docs-layout';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';
import '@/ui/docs/docs.css';

export const Route = createFileRoute('/docs')({
  component: DocsLayoutRoute,
});

function DocsLayoutRoute() {
  return (
    <DocsLayout>
      <Outlet />
    </DocsLayout>
  );
}
