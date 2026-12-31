import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import tailwindcss from '@tailwindcss/vite';
import viteReact from '@vitejs/plugin-react';
import { nitro } from 'nitro/vite';
import { defineConfig } from 'vite';
import tsconfigPaths from 'vite-tsconfig-paths';

function computeWidgetAssetVersion(): string {
  const hash = createHash('sha256');
  for (const rel of ['public/widget-frame.js', 'public/widget-frame.css']) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(resolve(import.meta.dirname, rel)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

const WIDGET_ASSET_VERSION = computeWidgetAssetVersion();
const WIDGET_ASSET_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=60';

// S4 (KEH-111): TanStack Start replaces the Next.js Pages Router as the HTTP
// shell. nitro preset is pinned to `bun` in BOTH places (here + Dockerfile ENV
// NITRO_PRESET=bun) - without the pin, Nitro auto-detects Zeabur's builder and
// emits `.zeabur/output/...` instead of `.output`, breaking the Dockerfile's
// `COPY /app/.output`. See knowledge/tools/zeabur.md "Nitro / TanStack Start".
export default defineConfig({
  define: {
    __ARCOPS_BUILD_SHA__: JSON.stringify(
      process.env.ZEABUR_GIT_COMMIT_SHA || process.env.GITHUB_SHA || 'dev',
    ),
    __WIDGET_ASSET_VERSION__: JSON.stringify(WIDGET_ASSET_VERSION),
  },
  // Dev zone (`*.dev.arcops.cc`, machine-local loopback names served by the
  // portless proxy) exists so strict OAuth providers accept a real-looking
  // redirect URI instead of `.localhost`. Vite's Host check blocks unknown
  // hosts with 403, so the dev zone needs an explicit allowlist here.
  // Dev-server only: `vite build` and the nitro bun server never read
  // `server.*`, so production routing is unaffected.
  server: { host: true, allowedHosts: ['.dev.arcops.cc'] },
  plugins: [
    // plugins: cron scheduling lives in a Nitro runtime plugin (src/server/
    // cron.ts) because the TanStack server never loads Next's instrumentation.ts.
    // html-cache.ts defaults unopinionated HTML responses to Cache-Control:
    // no-cache (SSR pages shipped no header at all); it only fills in the
    // missing header, so explicit handler policies (SSE no-transform,
    // healthz no-store, attachment caching) and nitro's immutable /assets
    // rule keep precedence.
    nitro({
      preset: 'bun',
      plugins: ['./src/server/cron.ts', './src/server/html-cache.ts'],
      routeRules: {
        '/w.js': { headers: { 'cache-control': WIDGET_ASSET_CACHE_CONTROL } },
        '/widget-frame.js': { headers: { 'cache-control': WIDGET_ASSET_CACHE_CONTROL } },
        '/widget-frame.css': { headers: { 'cache-control': WIDGET_ASSET_CACHE_CONTROL } },
      },
    }),
    tanstackStart(),
    tailwindcss(),
    viteReact(),
    tsconfigPaths(),
  ],
});
