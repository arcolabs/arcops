const RETIRED_PSEO_PATH_RE = /^\/(?:compare|tools|integrations|models|playbook|zero-click)(?:\/|$)/;

/**
 * Returns HTTP 410 Gone for Wave B retired pSEO routes so search engines
 * de-index them cleanly and URL health monitors recognize intentional removal.
 */
export function retiredRouteResponse(request: Request): Response | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;

  const pathname = new URL(request.url).pathname.toLowerCase();
  if (!RETIRED_PSEO_PATH_RE.test(pathname)) return null;

  return new Response(request.method === 'HEAD' ? null : 'Gone', {
    status: 410,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Robots-Tag': 'noindex',
    },
  });
}
