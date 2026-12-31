import { createFileRoute } from '@tanstack/react-router';
import { isValidWidgetPublicKey } from '@/lib/widget/auth';
import { buildWidgetFrameCsp } from '@/lib/widget/origins';
import { getWidgetFrameConfigByPublicKey, type WidgetFrameConfig } from '@/lib/widget/service';

declare const __WIDGET_ASSET_VERSION__: string;

const WIDGET_ASSET_VERSION =
  typeof __WIDGET_ASSET_VERSION__ === 'string' && __WIDGET_ASSET_VERSION__
    ? __WIDGET_ASSET_VERSION__
    : 'dev';

/**
 * Safely serialize JSON for embedding inside `<script type="application/json">`.
 * Escapes `<`, `>`, `&`, U+2028, U+2029 so untrusted strings can never break out
 * of the script element.
 */
export function serializeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderWidgetFrameHtml(config: WidgetFrameConfig): string {
  const title = escapeHtmlText(config.theme.title || config.siteName || 'Support');
  const configJson = serializeJsonForScriptTag({
    publicKey: config.publicKey,
    siteName: config.siteName,
    logoUrl: config.logoUrl,
    allowedOrigins: config.allowedOrigins,
    theme: config.theme,
    maxAttachmentBytes: config.maxAttachmentBytes,
    allowGuest: config.allowGuest === true,
  });

  // Standalone HTML: ZERO TanStack Start inline hydration scripts and ZERO /t.js,
  // so strict `script-src 'self'` works natively without nonces or unsafe-inline.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>${title}</title>
<link rel="stylesheet" href="/widget-frame.css?v=${WIDGET_ASSET_VERSION}">
</head>
<body>
<div id="ww-root" class="ww-app" aria-live="polite"></div>
<script type="application/json" id="ww-config">${configJson}</script>
<script defer src="/widget-frame.js?v=${WIDGET_ASSET_VERSION}"></script>
</body>
</html>`;
}

export function notFoundWidgetFrameResponse(): Response {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Support unavailable</title></head><body><p>Support widget is unavailable.</p></body></html>',
    {
      status: 404,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildWidgetFrameCsp([]),
      },
    },
  );
}

export async function handleWidgetFrameGet(
  request: Request,
  loadConfig: typeof getWidgetFrameConfigByPublicKey = getWidgetFrameConfigByPublicKey,
): Promise<Response> {
  const url = new URL(request.url);
  const pk = url.searchParams.get('pk') ?? '';
  if (!isValidWidgetPublicKey(pk)) {
    return notFoundWidgetFrameResponse();
  }

  const config = await loadConfig(pk);
  if (!config || !config.enabled) {
    return notFoundWidgetFrameResponse();
  }

  return new Response(renderWidgetFrameHtml(config), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': buildWidgetFrameCsp(config.allowedOrigins),
    },
  });
}

export const Route = createFileRoute('/widget/frame')({
  server: {
    handlers: {
      GET: ({ request }) => handleWidgetFrameGet(request),
    },
  },
});
