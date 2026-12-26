import { createFileRoute } from '@tanstack/react-router';
import { activeWorkspaceId, sitesQueryOptions } from '@/ui/query-options';
import { ProductsPage } from './sites/index';

export const Route = createFileRoute('/_app/w/$workspaceSlug/products')({
  validateSearch: (search: Record<string, unknown>) => ({
    create: search.create === '1' ? ('1' as const) : undefined,
  }),
  loader: async ({ context }) => {
    if (typeof window === 'undefined') return;
    const workspaceId = await activeWorkspaceId(context.queryClient);
    if (workspaceId) {
      void context.queryClient.prefetchQuery(sitesQueryOptions(workspaceId, false));
    }
  },
  component: ProductsPage,
});
