import { createFileRoute } from '@tanstack/react-router';

import { getDocPage } from '@/lib/docs';
import { brand } from '@/ui/brand';
import { DocsArticle } from '@/ui/docs/docs-article';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

const QUICKSTART_PAGE = getDocPage('index')!;

export const Route = createFileRoute('/docs/')({
  loader: () => ({ origin: resolveRuntimeOrigin() }),
  head: () => ({
    meta: [
      { title: `${QUICKSTART_PAGE.title} | ${brand.name} Docs` },
      { name: 'description', content: QUICKSTART_PAGE.description },
      { property: 'og:title', content: `${QUICKSTART_PAGE.title} | ${brand.name} Docs` },
      { property: 'og:description', content: QUICKSTART_PAGE.description },
      { property: 'og:url', content: `${brand.url}/docs` },
    ],
    links: [{ rel: 'canonical', href: `${brand.url}/docs` }],
  }),
  component: DocsIndexPage,
});

function DocsIndexPage() {
  const { origin } = Route.useLoaderData();
  const page = getDocPage('index', origin || resolveRuntimeOrigin())!;
  return <DocsArticle page={page} />;
}
