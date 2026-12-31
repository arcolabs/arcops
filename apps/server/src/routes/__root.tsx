import { createRootRouteWithContext, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import type { QueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { brand } from '@/ui/brand';
import { ConnectorPopupAutoClose } from '@/ui/connector-popup';
import { LoadingProgress } from '@/ui/loading-progress';
import { GlobalErrorPage, GlobalNotFoundPage } from '@/ui/status-page';
import { reloadOnceAfterStaleChunk } from '@/ui/stale-chunk-reload';
import '@/ui/loading-progress.css';

// Client-only stale-deploy recovery: when a dynamic import of a content-hashed
// chunk fails (a tab outlived a deploy and the old asset is gone), Vite's
// preload helper dispatches vite:preloadError before the rejection reaches
// React. preventDefault stops the error from propagating; reloading picks up
// the current build's asset hashes before the app unmounts into the error
// boundary.
if (typeof window !== 'undefined') {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    reloadOnceAfterStaleChunk();
  });
}

// Arcops's own site row. /api/collect validates the browser Origin against the
// domain stored on the site id it is handed, so the tracker records nothing
// unless this is the id whose domain is this deployment's host. Kept
// overridable so a local or staging database can point at its own row instead
// of writing into the production one.
const SELF_SITE_ID = import.meta.env.VITE_ARCOPS_SELF_SITE_ID ?? '15';

export type RouterContext = {
  queryClient: QueryClient;
};

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'theme-color', content: '#111111' },
      { name: 'msvalidate.01', content: 'B77E65151C7D0E9F69C215A7088E13B6' },
      { title: brand.name },
      { name: 'description', content: brand.description },
      { property: 'og:type', content: 'website' },
      { property: 'og:site_name', content: brand.name },
      { property: 'og:title', content: brand.name },
      { property: 'og:description', content: brand.description },
      { property: 'og:image', content: brand.ogImage },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      {
        property: 'og:image:alt',
        content: 'arcops - Open-source operations control plane for agent-native teams.',
      },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: brand.name },
      { name: 'twitter:description', content: brand.description },
      { name: 'twitter:image', content: brand.ogImage },
    ],
    links: [
      { rel: 'icon', href: '/favicon/favicon.ico?v=4', sizes: 'any' },
      { rel: 'icon', href: '/favicon/favicon-32x32.png?v=4', type: 'image/png', sizes: '32x32' },
      { rel: 'icon', href: '/favicon/favicon-16x16.png?v=4', type: 'image/png', sizes: '16x16' },
      { rel: 'apple-touch-icon', href: '/favicon/apple-touch-icon.png?v=4', sizes: '180x180' },
      { rel: 'manifest', href: '/favicon/site.webmanifest' },
    ],
  }),
  component: RootComponent,
  notFoundComponent: GlobalNotFoundPage,
  errorComponent: GlobalErrorPage,
});

function RootComponent() {
  return (
    <RootDocument>
      <Outlet />
    </RootDocument>
  );
}

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* Arcops measures its own site with its own tracker. This has to stay a
            plain classic script: t.js reads data-site off document.currentScript
            and derives /api/collect from its own src, so a module import or a
            bundled include resolves an empty site id and records nothing. */}
        <script defer src="/t.js" data-site={SELF_SITE_ID} data-exclude-paths="/w/,/widget/" />
        <HeadContent />
      </head>
      <body>
        <LoadingProgress />
        {children}
        <ConnectorPopupAutoClose />
        <Scripts />
      </body>
    </html>
  );
}
