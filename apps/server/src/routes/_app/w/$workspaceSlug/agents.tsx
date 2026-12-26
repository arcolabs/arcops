import { createFileRoute } from '@tanstack/react-router';
import { activeWorkspaceId, workspaceAgentOverviewQueryOptions } from '@/ui/query-options';
import { AgentsView } from '@/ui/site-dashboard/agents-view';
import { useWorkspace } from '@/ui/use-session';

export const Route = createFileRoute('/_app/w/$workspaceSlug/agents')({
  loader: async ({ context }) => {
    if (typeof window === 'undefined') return;
    const workspaceId = await activeWorkspaceId(context.queryClient);
    if (workspaceId) {
      void context.queryClient.prefetchQuery(workspaceAgentOverviewQueryOptions(workspaceId, 20));
    }
  },
  component: WorkspaceAgentsPage,
});

function WorkspaceAgentsPage() {
  const workspace = useWorkspace(true);
  if (workspace.status !== 'ready') return null;

  return (
    <AgentsView
      workspaceId={workspace.workspace.id}
      workspaceSlug={workspace.workspace.slug}
      currentRole={workspace.workspace.role}
    />
  );
}
