import { ArrowLeftIcon } from '@phosphor-icons/react';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';

import { getDocPage } from '@/lib/docs';
import { brand } from '@/ui/brand';
import { DocsArticle } from '@/ui/docs/docs-article';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

export const Route = createFileRoute('/docs/$slug')({
  server: {
    handlers: {
      GET: ({ params, next }) => {
        if (!params.slug.endsWith('.md')) {
          return next();
        }
        const cleaned = params.slug.replace(/\.md$/i, '').trim().toLowerCase();
        const page = getDocPage(cleaned, resolveRuntimeOrigin());
        const markdown = page ? `${page.markdown.trim()}\n` : null;
        if (!markdown) {
          return new Response('Not found\n', {
            status: 404,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
        return new Response(markdown, {
          status: 200,
          headers: {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
        });
      },
    },
  },
  loader: ({ params }) => {
    if (params.slug === 'index' || params.slug === 'connector' || params.slug.endsWith('.md')) {
      throw notFound();
    }
    const page = getDocPage(params.slug);
    if (!page) {
      throw notFound();
    }
    return { slug: page.slug, origin: resolveRuntimeOrigin() };
  },
  head: ({ params }) => {
    const page = getDocPage(params.slug);
    if (!page) {
      return {
        meta: [{ title: `Page Not Found | ${brand.name} Docs` }],
      };
    }
    return {
      meta: [
        { title: `${page.title} | ${brand.name} Docs` },
        { name: 'description', content: page.description },
        { property: 'og:title', content: `${page.title} | ${brand.name} Docs` },
        { property: 'og:description', content: page.description },
        { property: 'og:url', content: `${brand.url}${page.path}` },
      ],
      links: [{ rel: 'canonical', href: `${brand.url}${page.path}` }],
    };
  },
  component: DocsSlugPage,
  notFoundComponent: DocsNotFoundPage,
});

function DocsSlugPage() {
  const { slug, origin } = Route.useLoaderData();
  const page = getDocPage(slug, origin || resolveRuntimeOrigin());
  if (!page) return <DocsNotFoundPage />;
  return <DocsArticle page={page} />;
}

function DocsNotFoundPage() {
  return (
    <main className="docs-main">
      <div className="docs-article-column">
        <div className="docs-not-found">
          <p className="docs-not-found-code">404</p>
          <h1 className="docs-not-found-title">Documentation page not found</h1>
          <p className="docs-not-found-desc">
            The page you requested does not exist in the Arcops documentation index. Use the sidebar
            or press ⌘K to search across all guides.
          </p>
          <Link to="/docs" className="docs-not-found-link">
            <ArrowLeftIcon size={14} aria-hidden="true" />
            <span>Back to Quickstart</span>
          </Link>
        </div>
      </div>
    </main>
  );
}
