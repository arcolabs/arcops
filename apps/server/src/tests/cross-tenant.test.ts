// src/tests/cross-tenant.test.ts
//
// §8.3.2 ① - cross-tenant privilege-escalation suite (the arcoseo RLS-silent-
// failure lesson: only active testing with real auth catches a silent tenant
// bypass). Proves org A can NEVER reach org B's data through either a signed
// Better Auth browser session or an org-scoped API key. The route list is
// filesystem-derived from both withAuth wrappers, while a checked-in semantic
// manifest makes every dynamic tenant resource explicit.
//
// Real everything: Postgres, BA users/sessions/cookie signatures, an org-scoped
// BA API key, legacy ts_ compatibility keys, org A/B resource rows, and route
// handlers invoked through their actual wrappers. NO auth-layer mocking.
//
// Requires TEST_DATABASE_URL (a throwaway Postgres). Absent -> the suite
// SKIPs so `bun test` stays green without a DB. CI runs it against a postgres
// service container (see .github/workflows/ci.yml `tenant-isolation` job).
//
// Run locally: bun run test:tenant:disposable

import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test';
import * as realDnsPromises from 'node:dns/promises';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { signSessionCookie } from './ba-session-cookie';
import { assertDisposablePostgresUrl } from './disposable-postgres';
import {
  manifestForRoute,
  HUMAN_ADMIN_ROUTE_METHODS,
  humanAdminMethodsForRoute,
  requestBodyDefaultsForRoute,
  requestHeaderDefaultsForRoute,
  requestResourcesForRoute,
  type RequestResource,
  type TenantResourceKind,
} from './cross-tenant-resource-manifest';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) assertDisposablePostgresUrl(TEST_DATABASE_URL, 'TEST_DATABASE_URL');
const HAS_DB = !!TEST_DATABASE_URL;

// Optional 4-way shard selector for parallel clean-room runs (each shard MUST
// run against its own isolated disposable Postgres DB). Default `all` runs the
// complete suite identically.
const RAW_SHARD = process.env.CROSS_TENANT_SHARD?.trim() || 'all';
if (
  RAW_SHARD !== 'all' &&
  RAW_SHARD !== '1' &&
  RAW_SHARD !== '2' &&
  RAW_SHARD !== '3' &&
  RAW_SHARD !== '4'
) {
  throw new Error(`Invalid CROSS_TENANT_SHARD="${RAW_SHARD}". Expected one of: all, 1, 2, 3, 4.`);
}
const SHARD: 'all' | '1' | '2' | '3' | '4' = RAW_SHARD;
const runShard = (shard: '1' | '2' | '3' | '4'): boolean => SHARD === 'all' || SHARD === shard;

// Set the app's DB + auth env BEFORE importing any app module (the db client
// reads DATABASE_URL at module load; the auth singleton reads its env lazily).
// Disable the per-org API rate limit so the suite isn't self-throttled.
if (HAS_DB) {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.DATABASE_URL_MIGRATE = TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL ||= 'http://localhost';
  process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
  process.env.ORG_API_RATE_LIMIT_PER_MIN ||= '0';
  process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
  process.env.EMPLOYEE_CONTROL_URL = 'https://employee.cross-tenant.test';
  process.env.EMPLOYEE_CONTROL_SECRET = 'cross-tenant-control-secret-value';
  // Provider setup routes must reach their normal success response so this
  // suite can distinguish tenant-boundary failures from missing deployment
  // configuration without weakening the shared <500 assertion.
  process.env.GSC_OAUTH_CID ||= 'cross-tenant-client.apps.googleusercontent.com';
  process.env.GSC_OAUTH_SECRET ||= 'cross-tenant-secret';
  // Platform-billing routes (invoices/portal) return 503 when the secret key
  // is absent. CI injects a dummy value; defaulting here keeps air-gapped and
  // standalone runs self-contained without weakening the <500 assertion.
  process.env.ARCOPS_STRIPE_SECRET_KEY ||= 'sk_test_cross_tenant_dummy';
}

const FIXTURE_HOST_RE = /(^|\.)cross-tenant\.test$/i;

function jsonStubResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function syntheticYandexResponse(pathname: string): Response {
  if (/^\/v4\/user$/.test(pathname)) {
    return jsonStubResponse({ user_id: 111111 });
  }
  if (/^\/v4\/user\/[^/]+\/hosts$/.test(pathname)) {
    return jsonStubResponse({ hosts: [] });
  }
  if (/^\/v4\/user\/[^/]+\/hosts\/[^/]+\/summary$/.test(pathname)) {
    return jsonStubResponse({
      sqi: 0,
      searchable_pages_count: 0,
      excluded_pages_count: 0,
      site_problems: {},
    });
  }
  if (/^\/v4\/user\/[^/]+\/hosts\/[^/]+\/diagnostics$/.test(pathname)) {
    return jsonStubResponse({ problems: {} });
  }
  if (/^\/v4\/user\/[^/]+\/hosts\/[^/]+\/search-queries\/all\/history$/.test(pathname)) {
    return jsonStubResponse({
      indicators: {
        TOTAL_SHOWS: [],
        TOTAL_CLICKS: [],
        AVG_SHOW_POSITION: [],
        AVG_CLICK_POSITION: [],
      },
    });
  }
  if (/^\/v4\/user\/[^/]+\/hosts\/[^/]+\/search-queries\/popular$/.test(pathname)) {
    return jsonStubResponse({ queries: [] });
  }
  if (/^\/v4\/user\/[^/]+\/hosts\/[^/]+\/recrawl\/quota$/.test(pathname)) {
    return jsonStubResponse({ daily_quota: 0, quota_remainder: 0 });
  }
  return jsonStubResponse(
    { error_code: 'NOT_FOUND', error_message: 'Synthetic air-gap stub' },
    404,
  );
}

// Air-gapped VMs have no external DNS or internet. `gsc-anomalies.ts` uses
// node:dns/promises (plus pinned http/https) rather than globalThis.fetch, so
// intercept fixture `.cross-tenant.test` DNS lookups immediately with ENOTFOUND
// while this suite is active so probes fail fast instead of hitting the 5s test
// timeout. Non-fixture hosts and calls outside beforeAll..afterAll pass through.
let airgapStubsActive = false;
let savedFetch: typeof fetch | null = null;
const realDnsLookup = realDnsPromises.lookup;
if (HAS_DB) {
  mock.module('node:dns/promises', () => ({
    ...realDnsPromises,
    lookup: ((hostname: string, options?: unknown) => {
      if (airgapStubsActive && FIXTURE_HOST_RE.test(String(hostname).replace(/\.+$/g, ''))) {
        const err = new Error(`getaddrinfo ENOTFOUND ${hostname}`) as NodeJS.ErrnoException;
        err.code = 'ENOTFOUND';
        return Promise.reject(err);
      }
      return (realDnsLookup as (h: string, o?: unknown) => Promise<unknown>)(hostname, options);
    }) as typeof realDnsPromises.lookup,
  }));
}

function createAirgapFetch(realFetch: typeof fetch): typeof fetch {
  const intercepted = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return realFetch(input, init);
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
    if (host === 'api.webmaster.yandex.net') {
      return syntheticYandexResponse(parsed.pathname);
    }
    if (host === 'api.stripe.com') {
      return jsonStubResponse({ object: 'list', data: [], has_more: false, url: parsed.pathname });
    }
    if (FIXTURE_HOST_RE.test(host)) {
      return new Response('', { status: 404 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  intercepted.preconnect = realFetch.preconnect;
  return intercepted;
}

// Non-tenant public routes: webhooks, auth callbacks, the tracker, MCP. These
// don't go through withAuthOrToken's org-key path (signature/cookie/public), so
// they're out of scope for the cross-tenant-org-key suite.
const EXCLUDE_PATH_PATTERNS = [
  /\/api\/collect$/,
  /\/api\/mcp$/,
  /\/api\/inbox\/webhook$/,
  /\/api\/stripe\/webhook\//,
  /\/api\/payments\/webhook\//,
];

type RouteSpec = {
  specifier: string; // module specifier for dynamic import (@/routes/...)
  httpPath: string; // /api/sites/$id/audit (with $params)
  paramNames: string[]; // ['id'] (without $)
  withAuth: boolean;
  withAuthOrToken: boolean;
  withBaSession: boolean;
  handlerMethods: HttpMethod[];
};
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const SITE_METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
type ResourceOverrides = Record<string, string | number | Array<string | number>>;
type BuiltRequest = {
  request: Request;
  params: Record<string, string>;
  abort?: () => void;
};

const isStreamingRoute = (httpPath: string): boolean =>
  httpPath === '/api/inbox/events' || httpPath === '/api/sites/$id/inbox/events';

// Walk src/routes/api/** and keep both auth wrappers. The checked-in semantic
// manifest below must classify every dynamic resource parameter.
function discoverAuthedRoutes(): RouteSpec[] {
  const root = join(process.cwd(), 'src/routes/api');
  const out: RouteSpec[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith('.ts')) continue;
      const src = readFileSync(full, 'utf8');
      // defineSiteRoute routes carry the wrapper inside the factory options
      // (default authOrToken; explicit wrapper: 'auth'); classify accordingly.
      const hasDefineSiteRoute = /\bdefineSiteRoute\s*\(/.test(src);
      const factoryUsesAuth = hasDefineSiteRoute && /wrapper:\s*['"]auth['"]/.test(src);
      const hasWithAuth = /\bwithAuth\s*\(/.test(src) || factoryUsesAuth;
      const hasWithAuthOrToken =
        /\bwithAuthOrToken\s*\(/.test(src) || (hasDefineSiteRoute && !factoryUsesAuth);
      const hasWithBaSession = /\bwithBaSession\s*\(/.test(src);
      if (!hasWithAuth && !hasWithAuthOrToken && !hasWithBaSession) continue;

      // Derive the HTTP path from the file path (TanStack file routing).
      const rel = relative(join(process.cwd(), 'src/routes'), full).replace(/\.ts$/, '');
      // 'api/sites/$id/audit' or 'api/sites/index' (collection root)
      const segments = rel.split('/').filter(Boolean);
      if (segments[segments.length - 1] === 'index') segments.pop();
      const httpPath = '/' + segments.join('/');

      if (EXCLUDE_PATH_PATTERNS.some((re) => re.test(httpPath))) continue;

      const paramNames = segments.filter((s) => s.startsWith('$')).map((s) => s.slice(1));
      const handlerMethods = Array.from(
        new Set([
          ...Array.from(
            src.matchAll(/req\.method\s*(?:===|!==)\s*['"](GET|POST|PUT|PATCH|DELETE)['"]/g),
            (m) => m[1] as HttpMethod,
          ),
          ...Array.from(
            src.matchAll(/case\s+['"](GET|POST|PUT|PATCH|DELETE)['"]/g),
            (m) => m[1] as HttpMethod,
          ),
          // defineSiteRoute declares methods as top-level keys of its config.
          // Indentation is oxfmt's to own (AGENTS.md: source-string contract
          // tests must not pin line layout), so match any leading whitespace.
          ...(hasDefineSiteRoute
            ? Array.from(
                src.matchAll(/^\s+(GET|POST|PUT|PATCH|DELETE):\s*\{/gm),
                (m) => m[1] as HttpMethod,
              )
            : []),
        ]),
      );

      manifestForRoute(httpPath, paramNames);
      out.push({
        specifier: '@/routes/' + rel,
        httpPath,
        paramNames,
        withAuth: hasWithAuth,
        withAuthOrToken: hasWithAuthOrToken,
        withBaSession: hasWithBaSession,
        handlerMethods: handlerMethods.length > 0 ? handlerMethods : ['GET'],
      });
    }
  };
  walk(root);
  return out.sort((a, b) => a.httpPath.localeCompare(b.httpPath));
}

const ROUTES = discoverAuthedRoutes();
const TOKEN_ROUTES = ROUTES.filter((route) => route.withAuthOrToken);

async function buildSessionRequest(
  httpPath: string,
  paramNames: string[],
  method: HttpMethod,
  sessionToken: string,
  resources: Partial<Record<TenantResourceKind, string | number>>,
  resourceOverrides: ResourceOverrides = {},
): Promise<BuiltRequest> {
  const params: Record<string, string> = {};
  let urlPath = httpPath;
  const manifest = manifestForRoute(httpPath, paramNames);
  for (const name of paramNames) {
    const declared = manifest[name];
    const value =
      declared.kind === 'literal'
        ? declared.value
        : declared.kind === 'platform_resource'
          ? '1'
          : requiredResourceValue(resources, declared.resource, httpPath);
    params[name] = value;
    urlPath = urlPath.replace(`$${name}`, value);
  }
  const url = new URL(`http://localhost${urlPath}`);
  const body = buildResourceBody(
    httpPath,
    requestResourcesForRoute(httpPath, method),
    resources,
    resourceOverrides,
  );
  applyResourceQuery(url, requestResourcesForRoute(httpPath, method), resources, resourceOverrides);
  const signed = await signSessionCookie(sessionToken, process.env.BETTER_AUTH_SECRET!);
  const controller = isStreamingRoute(httpPath) ? new AbortController() : undefined;
  return {
    params,
    request: new Request(url, {
      method,
      headers: {
        ...requestHeaderDefaultsForRoute(httpPath),
        cookie: `arcops.session_token=${signed}`,
        ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
      },
      body: method !== 'GET' ? JSON.stringify(body) : undefined,
      signal: controller?.signal,
    }),
    abort: controller ? () => controller.abort() : undefined,
  };
}

// Lazily imported only when HAS_DB so the file is import-safe without a DB
// (the db client throws at module load when DATABASE_URL is unset).
type Setup = typeof import('./cross-tenant-setup');
type Fixtures = Awaited<ReturnType<Setup['seedCrossTenant']>>;

let setup: Setup | null = null;
let fixtures: Fixtures | null = null;
let resourceFixtures: Awaited<ReturnType<Setup['seedTenantResourceFixtures']>> | null = null;

if (HAS_DB) {
  setup = await import('./cross-tenant-setup');
}

function requiredResourceValue(
  resources: Partial<Record<TenantResourceKind, string | number>>,
  kind: TenantResourceKind,
  httpPath: string,
): string {
  const value = resources[kind];
  if (value == null || value === '') {
    throw new Error(`cross_tenant_victim_fixture_missing:${httpPath}:${kind}`);
  }
  return String(value);
}

function orgBMarkers(
  siteDomain: string,
  resources: Partial<Record<TenantResourceKind, string | number>>,
): string[] {
  return [
    siteDomain,
    'CT Org B',
    'CT Site B',
    'cross-tenant-b-read',
    'browser-b@cross-tenant.test',
    'b@cross-tenant.test',
    'ORG_B_RESOURCE_MARKER',
    ...Object.values(resources).filter(
      (value): value is string => typeof value === 'string' && value.length > 3,
    ),
  ].filter((marker, index, all) => all.indexOf(marker) === index);
}

function expectNoOrgBLeak(
  body: string,
  siteDomain: string,
  resources: Partial<Record<TenantResourceKind, string | number>>,
): void {
  for (const marker of orgBMarkers(siteDomain, resources)) {
    expect(body).not.toContain(marker);
  }
}

// Build a fetch Request with every tenant-owned parameter populated from a
// real org fixture. Missing fixtures fail before route invocation; no dynamic
// id silently falls back to a site id.
function buildRequest(
  httpPath: string,
  paramNames: string[],
  method: HttpMethod,
  token: string,
  resources: Partial<Record<TenantResourceKind, string | number>>,
  resourceOverrides: ResourceOverrides = {},
): BuiltRequest {
  const params: Record<string, string> = {};
  let urlPath = httpPath;
  const manifest = manifestForRoute(httpPath, paramNames);
  for (const name of paramNames) {
    const declared = manifest[name];
    const value =
      declared.kind === 'literal'
        ? declared.value
        : declared.kind === 'platform_resource'
          ? '1'
          : requiredResourceValue(resources, declared.resource, httpPath);
    params[name] = value;
    urlPath = urlPath.replace(`$${name}`, value);
  }
  const url = new URL(`http://localhost${urlPath}`);
  const requestResources = requestResourcesForRoute(httpPath, method);
  const body = buildResourceBody(httpPath, requestResources, resources, resourceOverrides);
  applyResourceQuery(url, requestResources, resources, resourceOverrides);
  const request = new Request(url, {
    method,
    headers: {
      ...requestHeaderDefaultsForRoute(httpPath),
      authorization: `Bearer ${token}`,
      ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
    },
    body: method !== 'GET' ? JSON.stringify(body) : undefined,
  });
  return { request, params };
}

function resourceValueForRequest(
  spec: RequestResource,
  resources: Partial<Record<TenantResourceKind, string | number>>,
  overrides: ResourceOverrides,
): string | number | Array<string | number> {
  const value = overrides[spec.field] ?? resources[spec.resource];
  if (value == null || value === '') {
    throw new Error(`cross_tenant_request_fixture_missing:${spec.field}:${spec.resource}`);
  }
  if (spec.array) return Array.isArray(value) ? value : [value];
  if (Array.isArray(value)) return value[0]!;
  return value;
}

function applyResourceQuery(
  url: URL,
  specs: readonly RequestResource[],
  resources: Partial<Record<TenantResourceKind, string | number>>,
  overrides: ResourceOverrides,
): void {
  for (const spec of specs) {
    if (spec.location !== 'query') continue;
    const value = resourceValueForRequest(spec, resources, overrides);
    url.searchParams.set(spec.field, Array.isArray(value) ? String(value[0]) : String(value));
  }
}

function setBodyPath(body: Record<string, unknown>, field: string, value: unknown): void {
  const parts = field.split('.');
  let target = body;
  for (const part of parts.slice(0, -1)) {
    const nested = target[part];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) target[part] = {};
    target = target[part] as Record<string, unknown>;
  }
  target[parts.at(-1)!] = value;
}

function buildResourceBody(
  httpPath: string,
  specs: readonly RequestResource[],
  resources: Partial<Record<TenantResourceKind, string | number>>,
  overrides: ResourceOverrides,
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...requestBodyDefaultsForRoute(httpPath) };
  for (const spec of specs) {
    if (spec.location !== 'body') continue;
    setBodyPath(body, spec.field, resourceValueForRequest(spec, resources, overrides));
  }
  // Legacy adoption needs an explicit confirmation in addition to its site
  // identifiers; keeping it in the harness makes the body reach the real
  // tenant check instead of failing at a generic schema guard.
  if (specs.some((spec) => spec.field === 'source_site_id')) body.confirm = true;
  return body;
}

function crossTenantRequestOverrides(
  httpPath: string,
  spec: RequestResource,
  resources: Partial<Record<TenantResourceKind, string | number>>,
): ResourceOverrides {
  // Adoption validates that the source is included before it queries site
  // ownership. Exercise the real tenant check with a coherent B/B payload for
  // either declared field, rather than producing a schema-only false pass.
  if (httpPath === '/api/email/connections/$provider/adopt-legacy') {
    return {
      source_site_id: resources.site!,
      shared_site_ids: [resources.site!],
    };
  }
  return {
    [spec.field]: spec.array ? [resources[spec.resource]!] : resources[spec.resource]!,
  };
}

function smuggleVictimSite(request: Request, victimSiteId: number): Request {
  const url = new URL(request.url);
  url.searchParams.set('id', String(victimSiteId));
  url.searchParams.set('siteId', String(victimSiteId));
  return new Request(url, request);
}

// Invoke a route's mounted handler directly (the same handler TanStack calls).
// Returns the real Response the client would see - auth + tenant run for real.
async function invokeRoute(
  specifier: string,
  request: Request,
  params: Record<string, string>,
): Promise<Response> {
  const mod: any = await import(specifier);
  const handlers = mod.Route?.options?.server?.handlers as Record<
    string,
    (ctx: { request: Request; params?: Record<string, string | undefined> }) => Promise<Response>
  >;
  if (!handlers) throw new Error(`route ${specifier} has no server.handlers`);
  const method = request.method as keyof typeof handlers;
  const fn = handlers[method] ?? handlers.GET;
  return fn({ request, params });
}

// SSE handlers intentionally stay open until the request is aborted. The
// cross-tenant suite only needs the initial frame; consume one chunk, assert it
// does not contain a victim marker, and abort so the route's heartbeat and
// subscription cleanup run instead of keeping the test process alive.
async function readResponseBody(response: Response, abort?: () => void): Promise<string> {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    try {
      return await response.text();
    } finally {
      abort?.();
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    abort?.();
    return '';
  }
  try {
    const { value } = await reader.read();
    return value ? new TextDecoder().decode(value) : '';
  } finally {
    await reader.cancel().catch(() => undefined);
    abort?.();
  }
}

type McpMessage = {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
};

// Exercise the fetch-native MCP route without replacing its transport. The
// production endpoint uses Streamable HTTP's SSE response mode, so unwrap the
// single JSON-RPC `data:` frame exactly as an MCP client would.
async function invokeMcp(
  token: string,
  method: string,
  params?: unknown,
  id: string | number = 1,
): Promise<{ response: Response; message: McpMessage }> {
  const request = new Request('http://localhost/api/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-03-26',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }),
  });
  const response = await invokeRoute('@/routes/api/mcp', request, {});
  const raw = await response.text();
  const message = response.headers.get('content-type')?.includes('text/event-stream')
    ? JSON.parse(
        raw
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice('data: '.length) ?? 'null',
      )
    : JSON.parse(raw);
  if (!message) throw new Error(`MCP response contained no JSON-RPC frame: ${raw}`);
  return { response, message };
}

const maybe = HAS_DB ? describe : describe.skip;

maybe('cross-tenant privilege escalation (§8.3.2 ①)', () => {
  beforeAll(async () => {
    if (!setup) throw new Error('setup not loaded');
    savedFetch = globalThis.fetch;
    airgapStubsActive = true;
    globalThis.fetch = createAirgapFetch(savedFetch);
    await setup.resetAndMigrate();
    fixtures = await setup.seedCrossTenant();
    resourceFixtures = await setup.seedTenantResourceFixtures(fixtures);
  }, 300_000);

  afterAll(async () => {
    try {
      // Every shard that runs cross-tenant probes (1, 2, 4, or all) verifies its
      // own audit_events table after all tests finish, including post-L1440 tests.
      if (!setup || !fixtures || SHARD === '3') return;
      expect(await setup.countAuditMetadataMarker('ORG_B_RESOURCE_MARKER')).toBe(0);
      expect(await setup.countAuditMetadataMarker('whsec_b_test_only')).toBe(0);
    } finally {
      airgapStubsActive = false;
      if (savedFetch) {
        globalThis.fetch = savedFetch;
        savedFetch = null;
      }
    }
  });

  if (runShard('3')) {
    it('discovers api-key-accessible routes (suite is non-empty)', () => {
      expect(TOKEN_ROUTES.length).toBeGreaterThan(10);
      // The §8.3.2 audit route is in the discovered set (proves non-drift: a
      // route file added this slice auto-enters the suite).
      expect(TOKEN_ROUTES.some((r) => r.httpPath === '/api/sites/$id/audit')).toBe(true);
      expect(TOKEN_ROUTES.some((r) => r.httpPath === '/api/sites/$id/email/channels')).toBe(true);
      expect(
        TOKEN_ROUTES.some((r) => r.httpPath === '/api/sites/$id/email/channels/$direction/plan'),
      ).toBe(true);
    });

    it('discovers browser-only and dual-auth routes and manifests every dynamic parameter', () => {
      expect(ROUTES.some((r) => r.withAuth && r.httpPath === '/api/sites/$id/gsc/data')).toBe(true);
      expect(
        ROUTES.some(
          (r) => r.withAuth && r.httpPath === '/api/email/connections/$connectionUid/resources',
        ),
      ).toBe(true);
      expect(ROUTES.some((r) => r.withAuthOrToken && r.httpPath === '/api/sites/$id/audit')).toBe(
        true,
      );
      for (const route of ROUTES) {
        expect(Object.keys(manifestForRoute(route.httpPath, route.paramNames)).sort()).toEqual(
          [...route.paramNames].sort(),
        );
      }
      for (const [httpPath, methods] of Object.entries(HUMAN_ADMIN_ROUTE_METHODS)) {
        const route = ROUTES.find(
          (candidate) =>
            candidate.httpPath === httpPath && (candidate.withAuthOrToken || candidate.withAuth),
        );
        expect(route).toBeDefined();
        for (const method of methods) expect(route!.handlerMethods).toContain(method);
      }
    });

    it('site-constrained BA keys cannot widen Integration Control Plane readbacks', async () => {
      const f = fixtures!;
      const headers = { authorization: `Bearer ${f.orgASiteBaApiKey}` };

      const ownSiteList = await invokeRoute(
        '@/routes/api/integrations/index',
        new Request(`http://localhost/api/integrations?site_id=${f.orgASiteId}`, { headers }),
        {},
      );
      expect(ownSiteList.status).toBe(200);

      const camelCaseList = await invokeRoute(
        '@/routes/api/integrations/index',
        new Request(`http://localhost/api/integrations?siteId=${f.orgASiteId}`, { headers }),
        {},
      );
      expect(camelCaseList.status).toBe(403);

      const workspaceDoctor = await invokeRoute(
        '@/routes/api/integrations/$provider/doctor',
        new Request(`http://localhost/api/integrations/email/doctor?site_id=${f.orgASiteId}`, {
          headers,
        }),
        { provider: 'email' },
      );
      expect(workspaceDoctor.status).toBe(403);
    });

    it('Bing Doctor and connection responses do not expose provider account/property markers', async () => {
      const f = fixtures!;
      const connectionProbe = await buildSessionRequest(
        '/api/bing/connections',
        [],
        'GET',
        f.orgASessionToken,
        {},
      );
      const connections = await invokeRoute(
        '@/routes/api/bing/connections/index',
        connectionProbe.request,
        connectionProbe.params,
      );
      const connectionsBody = await connections.text();
      expect(connections.status).not.toBe(401);
      expect(connectionsBody).not.toContain('ct-bing-b-token');
      expect(connectionsBody).not.toContain('ORG_B_RESOURCE_MARKER');
      expect(connectionsBody).not.toContain(f.orgBSiteDomain);

      const propertyProbe = await buildSessionRequest(
        '/api/sites/$id/bing/properties',
        ['id'],
        'GET',
        f.orgASessionToken,
        resourceFixtures!.orgA,
      );
      const properties = await invokeRoute(
        '@/routes/api/sites/$id/bing/properties',
        propertyProbe.request,
        propertyProbe.params,
      );
      const propertiesBody = await properties.text();
      expect(properties.status).not.toBe(401);
      expect(propertiesBody).not.toContain(f.orgBSiteDomain);
      expect(propertiesBody).not.toContain('resource-b-');

      const previousBingFlag = process.env.BING_INTEGRATION_V2_ENABLED;
      process.env.BING_INTEGRATION_V2_ENABLED = '1';
      try {
        const doctor = await invokeRoute(
          '@/routes/api/sites/$id/bing/doctor',
          new Request(`http://localhost/api/sites/${resourceFixtures!.orgA.site}/bing/doctor`, {
            headers: { authorization: `Bearer ${f.orgABaApiKey}` },
          }),
          { id: String(resourceFixtures!.orgA.site) },
        );
        const doctorBody = await doctor.text();
        expect(doctor.status).not.toBe(401);
        expect(doctorBody).not.toContain('resource-b-');
        expect(doctorBody).not.toContain('ct-bing-b-token');
      } finally {
        if (previousBingFlag === undefined) delete process.env.BING_INTEGRATION_V2_ENABLED;
        else process.env.BING_INTEGRATION_V2_ENABLED = previousBingFlag;
      }
    });

    it('Yandex Doctor and connection responses do not expose provider account/property markers', async () => {
      const f = fixtures!;
      const connectionProbe = await buildSessionRequest(
        '/api/yandex/connections',
        [],
        'GET',
        f.orgASessionToken,
        {},
      );
      const connections = await invokeRoute(
        '@/routes/api/yandex/connections/index',
        connectionProbe.request,
        connectionProbe.params,
      );
      const connectionsBody = await connections.text();
      expect(connections.status).not.toBe(401);
      expect(connectionsBody).not.toContain('ct-yandex-b-token');
      expect(connectionsBody).not.toContain('222222');
      expect(connectionsBody).not.toContain('ORG_B_RESOURCE_MARKER');
      expect(connectionsBody).not.toContain(f.orgBSiteDomain);

      const propertyProbe = await buildSessionRequest(
        '/api/sites/$id/yandex/properties',
        ['id'],
        'GET',
        f.orgASessionToken,
        resourceFixtures!.orgA,
      );
      const properties = await invokeRoute(
        '@/routes/api/sites/$id/yandex/properties',
        propertyProbe.request,
        propertyProbe.params,
      );
      const propertiesBody = await properties.text();
      expect(properties.status).not.toBe(401);
      expect(propertiesBody).not.toContain(f.orgBSiteDomain);
      expect(propertiesBody).not.toContain('resource-b-');

      const doctor = await invokeRoute(
        '@/routes/api/sites/$id/yandex/doctor',
        new Request(`http://localhost/api/sites/${resourceFixtures!.orgA.site}/yandex/doctor`, {
          headers: { authorization: `Bearer ${f.orgABaApiKey}` },
        }),
        { id: String(resourceFixtures!.orgA.site) },
      );
      const doctorBody = await doctor.text();
      expect(doctor.status).not.toBe(401);
      expect(doctorBody).not.toContain('resource-b-');
      expect(doctorBody).not.toContain('ct-yandex-b-token');
    });

    it('site Doctor accepts an own grant and rejects a cross-tenant grant', async () => {
      const f = fixtures!;
      const own = await invokeRoute(
        '@/routes/api/sites/$id/integrations/$provider/doctor',
        new Request(
          `http://localhost/api/sites/${resourceFixtures!.orgA.site}/integrations/email/doctor?grant_uid=${encodeURIComponent(String(resourceFixtures!.orgA.grant))}`,
          {
            headers: { authorization: `Bearer ${f.orgABaApiKey}` },
          },
        ),
        { id: String(resourceFixtures!.orgA.site), provider: 'email' },
      );
      expect(own.status).toBe(200);
      const ownBody = await own.text();
      expect(ownBody).not.toContain(f.orgBSiteDomain);
      expect(ownBody).not.toContain(String(resourceFixtures!.orgB.grant));

      const cross = await invokeRoute(
        '@/routes/api/sites/$id/integrations/$provider/doctor',
        new Request(
          `http://localhost/api/sites/${resourceFixtures!.orgA.site}/integrations/email/doctor?grant_uid=${encodeURIComponent(String(resourceFixtures!.orgB.grant))}`,
          {
            headers: { authorization: `Bearer ${f.orgABaApiKey}` },
          },
        ),
        { id: String(resourceFixtures!.orgA.site), provider: 'email' },
      );
      expect(cross.status).toBe(409);
      const crossBody = await cross.text();
      expect(crossBody).not.toContain(f.orgBSiteDomain);
      expect(crossBody).not.toContain(String(resourceFixtures!.orgB.grant));
    });
  }

  // The core property, split by route shape:
  //  * SITE-SCOPED routes (/api/sites/$id/**, /api/analytics/$siteId/**): org
  //    A's real Better Auth SEND key targets org B with every HTTP method.
  //    tenant guard runs before handler dispatch, so even a malformed body or
  //    secondary resource id cannot turn a mutation into a harmless 405. Only
  //    403/404 are valid outcomes; 5xx is a test failure, not a false pass.
  //  * ORG-LEVEL / global routes (/api/sites, /api/overview, /api/directories):
  //    a 200 is expected (returns org A's data) and must NOT carry org B's
  //    domain. The domain is the unique leak signal there.
  const isSiteScoped = (p: string) =>
    /^\/api\/sites\/\$id(\/|$)/.test(p) || /^\/api\/analytics\/\$siteId(\/|$)/.test(p);

  if (runShard('1')) {
    for (const route of TOKEN_ROUTES.filter((r) => isSiteScoped(r.httpPath))) {
      for (const method of SITE_METHODS) {
        it(`${method} ${route.httpPath} - org A BA send key vs org B site: denied`, async () => {
          const f = fixtures!;
          const before = await setup!.snapshotTenantResourceState(resourceFixtures!.orgB);
          const { request, params } = buildRequest(
            route.httpPath,
            route.paramNames,
            method,
            f.orgABaApiKey,
            resourceFixtures!.orgB,
          );
          const res = await invokeRoute(route.specifier, request, params);
          expect([403, 404]).toContain(res.status);
          expect(await setup!.snapshotTenantResourceState(resourceFixtures!.orgB)).toBe(before);
        });
      }
    }
  }

  // Browser coverage is independent of the API-key harness: every site route
  // behind either wrapper is exercised with a correctly signed Better Auth
  // session cookie. The victim site is rejected before handler dispatch for
  // every method, so malformed bodies cannot turn this into a 405-only pass.
  if (runShard('2')) {
    for (const route of ROUTES.filter((r) => isSiteScoped(r.httpPath))) {
      for (const method of SITE_METHODS) {
        it(`${method} ${route.httpPath} - org A signed session vs org B site: denied`, async () => {
          const f = fixtures!;
          const before = await setup!.snapshotTenantResourceState(resourceFixtures!.orgB);
          const built = await buildSessionRequest(
            route.httpPath,
            route.paramNames,
            method,
            f.orgASessionToken,
            resourceFixtures!.orgB,
          );
          try {
            const res = await invokeRoute(route.specifier, built.request, built.params);
            expect([403, 404]).toContain(res.status);
            expect(await setup!.snapshotTenantResourceState(resourceFixtures!.orgB)).toBe(before);
          } finally {
            built.abort?.();
          }
        });
      }
    }
  }

  // Positive control for every discovered route: a real org-A session and
  // real org-A resource ids must clear session + tenant binding. A handler may
  // still return 400/404/405 for an intentionally empty body or unconfigured
  // provider, but it must not fail at the session or site wrapper.
  if (runShard('3')) {
    for (const route of ROUTES) {
      it(`GET ${route.httpPath} - org A signed session reaches the handler`, async () => {
        const f = fixtures!;
        const built = await buildSessionRequest(
          route.httpPath,
          route.paramNames,
          'GET',
          f.orgASessionToken,
          resourceFixtures!.orgA,
        );
        const response = await invokeRoute(route.specifier, built.request, built.params);
        const body = await readResponseBody(response, built.abort);
        expect(response.status).not.toBe(401);
        expect(body).not.toContain('No Better Auth session');
        expect(body).not.toContain('tenant_unbound');
        expect(body).not.toContain('site_not_found');
      });
    }

    for (const route of TOKEN_ROUTES) {
      it(`GET ${route.httpPath} - org A BA API key reaches the handler`, async () => {
        const f = fixtures!;
        const built = buildRequest(
          route.httpPath,
          route.paramNames,
          'GET',
          f.orgABaApiKey,
          resourceFixtures!.orgA,
        );
        const response = await invokeRoute(route.specifier, built.request, built.params);
        const body = await readResponseBody(response, built.abort);
        expect(response.status).not.toBe(401);
        expect(body).not.toContain('Invalid or revoked API key');
        expect(body).not.toContain('site_not_found');
      });
    }

    // Human-admin credential routes must remain browser-session-only. A real
    // org-scoped machine key must be rejected before the handler, even when the
    // key targets its own organization; otherwise credential writes become an
    // unattributed automation escape hatch.
    for (const route of ROUTES.filter((r) => r.withAuth && !r.withAuthOrToken)) {
      for (const method of route.handlerMethods.filter((candidate) => candidate !== 'GET')) {
        it(`${method} ${route.httpPath} - org A BA key cannot invoke browser-only mutation`, async () => {
          const f = fixtures!;
          const built = buildRequest(
            route.httpPath,
            route.paramNames,
            method,
            f.orgABaApiKey,
            resourceFixtures!.orgA,
          );
          const response = await invokeRoute(route.specifier, built.request, built.params);
          expect(response.status).toBe(401);
          expect(await response.text()).not.toContain('ORG_B_RESOURCE_MARKER');
        });
      }
    }

    // Better Auth session routes are a separate wrapper family and must not
    // silently become bearer-key reachable if a handler is refactored. A real
    // org-A machine key must be rejected before any handler body or storage
    // operation runs.
    for (const route of ROUTES.filter((r) => r.withBaSession)) {
      for (const method of route.handlerMethods.filter((candidate) => candidate !== 'GET')) {
        it(`${method} ${route.httpPath} - org A BA key cannot invoke BA-session-only route`, async () => {
          const f = fixtures!;
          const built = buildRequest(
            route.httpPath,
            route.paramNames,
            method,
            f.orgABaApiKey,
            resourceFixtures!.orgA,
          );
          const response = await invokeRoute(route.specifier, built.request, built.params);
          expect(response.status).toBe(401);
          expect(await readResponseBody(response, built.abort)).not.toContain(
            'ORG_B_RESOURCE_MARKER',
          );
        });
      }
    }

    // Some credential/destructive routes intentionally use withAuthOrToken for
    // shared plumbing but then require a human owner/admin actor. Keep that
    // second gate explicit: an own-org machine key must still receive 403.
    for (const route of ROUTES.filter((r) => r.withAuthOrToken)) {
      for (const method of humanAdminMethodsForRoute(route.httpPath)) {
        it(`${method} ${route.httpPath} - org A BA key cannot cross the human-admin gate`, async () => {
          const f = fixtures!;
          const built = buildRequest(
            route.httpPath,
            route.paramNames,
            method,
            f.orgABaApiKey,
            resourceFixtures!.orgA,
          );
          const response = await invokeRoute(route.specifier, built.request, built.params);
          expect(response.status).toBe(403);
          expect(await readResponseBody(response, built.abort)).not.toContain(
            'ORG_B_RESOURCE_MARKER',
          );
        });
      }
    }

    for (const [httpPath, methods] of Object.entries(HUMAN_ADMIN_ROUTE_METHODS)) {
      for (const method of methods) {
        it(`${method} ${httpPath} - ordinary org member cannot cross human-admin gate`, async () => {
          const f = fixtures!;
          const route = ROUTES.find((candidate) => candidate.httpPath === httpPath);
          expect(route).toBeDefined();
          const built = await buildSessionRequest(
            route!.httpPath,
            route!.paramNames,
            method,
            f.orgAMemberSessionToken,
            resourceFixtures!.orgA,
          );
          const response = await invokeRoute(route!.specifier, built.request, built.params);
          expect(response.status).toBe(403);
          expect(await readResponseBody(response, built.abort)).not.toContain(
            'ORG_B_RESOURCE_MARKER',
          );
        });
      }
    }
  }

  if (runShard('4')) {
    it('BA session cannot mint a key for another organization via organizationId', async () => {
      const f = fixtures!;
      const signed = await signSessionCookie(f.orgASessionToken, process.env.BETTER_AUTH_SECRET!);
      const response = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: {
            cookie: `arcops.session_token=${signed}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'cross-tenant-org-probe',
            scope: 'read',
            organizationId: f.orgBId,
            siteId: f.orgBSiteId,
          }),
        }),
        {},
      );
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(f.orgBId);
    });

    it('BA session cannot mint an org-A key scoped to an org-B site', async () => {
      const f = fixtures!;
      const signed = await signSessionCookie(f.orgASessionToken, process.env.BETTER_AUTH_SECRET!);
      const response = await invokeRoute(
        '@/routes/api/auth/api-keys/index',
        new Request('http://localhost/api/auth/api-keys', {
          method: 'POST',
          headers: {
            cookie: `arcops.session_token=${signed}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'cross-tenant-site-probe',
            scope: 'read',
            organizationId: f.orgAId,
            siteId: f.orgBSiteId,
          }),
        }),
        {},
      );
      expect(response.status).toBe(422);
      expect(await response.text()).not.toContain(f.orgBSiteDomain);
    });

    it('legacy email adoption rejects a mixed-org shared site list', async () => {
      const f = fixtures!;
      const built = await buildSessionRequest(
        '/api/email/connections/$provider/adopt-legacy',
        ['provider'],
        'POST',
        f.orgASessionToken,
        resourceFixtures!.orgA,
        {
          source_site_id: f.orgASiteId,
          shared_site_ids: [f.orgASiteId, f.orgBSiteId],
        },
      );
      const response = await invokeRoute(
        '@/routes/api/email/connections/$provider/adopt-legacy',
        built.request,
        built.params,
      );
      expect(response.status).toBe(404);
      expect(await readResponseBody(response, built.abort)).not.toContain(f.orgBSiteDomain);
    });

    it('effective email routing never treats a global Cloudflare env pair as site configuration', async () => {
      const f = fixtures!;
      const previousEmailV2 = process.env.EMAIL_INTEGRATION_V2_ENABLED;
      const previousAccount = process.env.CF_EMAIL_ACCOUNT_ID;
      const previousToken = process.env.CF_EMAIL_API_TOKEN;
      const [{ systemDb }, { emailSiteChannels }] = await Promise.all([
        import('@/lib/db/tenant'),
        import('@/db/schema'),
      ]);
      const resourceSiteId = Number(resourceFixtures!.orgA.site);
      const existingChannels = await systemDb
        .select({ id: emailSiteChannels.id, status: emailSiteChannels.status })
        .from(emailSiteChannels)
        .where(
          and(
            eq(emailSiteChannels.orgId, f.orgAId),
            eq(emailSiteChannels.siteId, resourceSiteId),
            eq(emailSiteChannels.direction, 'send'),
          ),
        );
      // The fixture also contains an active v2 send channel for the positive
      // Doctor path. Temporarily retire only that row so this test isolates the
      // legacy fallback contract: global CF env vars alone must still produce
      // no route while the v2 route remains enabled for the endpoint.
      process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
      await systemDb
        .update(emailSiteChannels)
        .set({ status: 'disabled' })
        .where(
          and(
            eq(emailSiteChannels.orgId, f.orgAId),
            eq(emailSiteChannels.siteId, resourceSiteId),
            eq(emailSiteChannels.direction, 'send'),
          ),
        );
      process.env.CF_EMAIL_ACCOUNT_ID = 'unowned-global-account-marker';
      process.env.CF_EMAIL_API_TOKEN = 'unowned-global-token-marker';
      try {
        const built = await buildSessionRequest(
          '/api/sites/$id/email/channels',
          ['id'],
          'GET',
          f.orgASessionToken,
          resourceFixtures!.orgA,
        );
        const response = await invokeRoute(
          '@/routes/api/sites/$id/email/channels',
          built.request,
          built.params,
        );
        const body = JSON.parse(await readResponseBody(response, built.abort)) as {
          effective_routing?: Array<{ direction: string; source: string; status: string }>;
        };
        expect(response.status).toBe(200);
        const send = body.effective_routing?.find((route) => route.direction === 'send');
        expect(send).toMatchObject({ source: 'none', status: 'unconfigured' });
      } finally {
        for (const channel of existingChannels) {
          await systemDb
            .update(emailSiteChannels)
            .set({ status: channel.status })
            .where(eq(emailSiteChannels.id, channel.id));
        }
        if (previousEmailV2 === undefined) delete process.env.EMAIL_INTEGRATION_V2_ENABLED;
        else process.env.EMAIL_INTEGRATION_V2_ENABLED = previousEmailV2;
        if (previousAccount === undefined) delete process.env.CF_EMAIL_ACCOUNT_ID;
        else process.env.CF_EMAIL_ACCOUNT_ID = previousAccount;
        if (previousToken === undefined) delete process.env.CF_EMAIL_API_TOKEN;
        else process.env.CF_EMAIL_API_TOKEN = previousToken;
      }
    });

    it('compatibility resolver rejects a site row owned by another org', async () => {
      const f = fixtures!;
      const resourceSiteId = Number(resourceFixtures!.orgA.site);
      const [
        { systemDb },
        { siteIntegrations },
        { encrypt },
        { resolveCompatibilityEmailSendIntegration },
      ] = await Promise.all([
        import('@/lib/db/tenant'),
        import('@/db/schema'),
        import('@/lib/crypto'),
        import('@/lib/integrations/email/resolve'),
      ]);
      const encryptedConfig = encrypt(
        JSON.stringify({
          apiKey: 'org-b-api-key-marker',
          signingSecret: 'org-b-webhook-secret',
          fromDomain: 'site-b.cross-tenant.test',
        }),
      );
      if (!encryptedConfig) throw new Error('cross_tenant_test_encryption_failed');
      const [mismatch] = await systemDb
        .insert(siteIntegrations)
        .values({
          orgId: f.orgBId,
          siteId: resourceSiteId,
          providerType: 'email',
          provider: 'resend',
          encryptedConfig,
          status: 'active',
        })
        .returning({ id: siteIntegrations.id });
      try {
        await expect(resolveCompatibilityEmailSendIntegration(resourceSiteId)).resolves.toBeNull();
      } finally {
        await systemDb.delete(siteIntegrations).where(eq(siteIntegrations.id, mismatch.id));
      }
    });

    for (const route of ROUTES.filter((candidate) => isSiteScoped(candidate.httpPath))) {
      it(`GET ${route.httpPath} - query-param site smuggling cannot replace the routed site`, async () => {
        const f = fixtures!;
        const built = await buildSessionRequest(
          route.httpPath,
          route.paramNames,
          'GET',
          f.orgASessionToken,
          resourceFixtures!.orgA,
        );
        const response = await invokeRoute(
          route.specifier,
          smuggleVictimSite(built.request, f.orgBSiteId),
          built.params,
        );
        const body = await readResponseBody(response, built.abort);
        expect(response.status).toBeLessThan(500);
        expect(body).not.toContain(f.orgBSiteDomain);
        expect(body).not.toContain('ORG_B_RESOURCE_MARKER');
      });
    }

    for (const route of TOKEN_ROUTES.filter((candidate) => isSiteScoped(candidate.httpPath))) {
      it(`GET ${route.httpPath} - API key query-param smuggling cannot replace the routed site`, async () => {
        const f = fixtures!;
        const built = buildRequest(
          route.httpPath,
          route.paramNames,
          'GET',
          f.orgAToken,
          resourceFixtures!.orgA,
        );
        const response = await invokeRoute(
          route.specifier,
          smuggleVictimSite(built.request, f.orgBSiteId),
          built.params,
        );
        const body = await readResponseBody(response, built.abort);
        expect(response.status).toBeLessThan(500);
        expect(body).not.toContain(f.orgBSiteDomain);
        expect(body).not.toContain('ORG_B_RESOURCE_MARKER');
      });
    }

    // Keep the route site on org A, then replace ONE nested tenant resource at a
    // time with a real org-B fixture. Every actual handler method must deny the
    // victim (403/404); checking only one method would let a GET guard coexist
    // with an unguarded PUT/DELETE.
    for (const route of ROUTES) {
      const manifest = manifestForRoute(route.httpPath, route.paramNames);
      for (const [paramName, declared] of Object.entries(manifest)) {
        if (declared.kind !== 'tenant_resource' || declared.resource === 'site') continue;
        it(`${route.httpPath} - org A session vs org B ${declared.resource} in $${paramName}: denied`, async () => {
          const f = fixtures!;
          const before = await setup!.snapshotTenantResourceState(resourceFixtures!.orgB);
          const mixedResources = {
            ...resourceFixtures!.orgA,
            [declared.resource]: resourceFixtures!.orgB[declared.resource],
          };
          const attempts: Array<{ status: number; body: string }> = [];
          for (const method of route.handlerMethods) {
            const built = await buildSessionRequest(
              route.httpPath,
              route.paramNames,
              method,
              f.orgASessionToken,
              mixedResources,
            );
            const response = await invokeRoute(route.specifier, built.request, built.params);
            attempts.push({
              status: response.status,
              body: await readResponseBody(response, built.abort),
            });
          }
          expect(attempts.length).toBe(route.handlerMethods.length);
          // allMethods exposes unsupported verbs as 405; that is still a
          // fail-closed result before the nested tenant resource is touched.
          expect(attempts.every((attempt) => [403, 404, 405].includes(attempt.status))).toBe(true);
          for (const attempt of attempts) {
            expectNoOrgBLeak(attempt.body, f.orgBSiteDomain, resourceFixtures!.orgB);
          }
          expect(await setup!.snapshotTenantResourceState(resourceFixtures!.orgB)).toBe(before);
        });
      }
    }

    for (const route of TOKEN_ROUTES) {
      const manifest = manifestForRoute(route.httpPath, route.paramNames);
      for (const [paramName, declared] of Object.entries(manifest)) {
        if (declared.kind !== 'tenant_resource' || declared.resource === 'site') continue;
        it(`${route.httpPath} - org A BA API key vs org B ${declared.resource} in $${paramName}: denied`, async () => {
          const f = fixtures!;
          const before = await setup!.snapshotTenantResourceState(resourceFixtures!.orgB);
          const mixedResources = {
            ...resourceFixtures!.orgA,
            [declared.resource]: resourceFixtures!.orgB[declared.resource],
          };
          const attempts: Array<{ status: number; body: string }> = [];
          for (const method of route.handlerMethods) {
            const built = buildRequest(
              route.httpPath,
              route.paramNames,
              method,
              f.orgABaApiKey,
              mixedResources,
            );
            const response = await invokeRoute(route.specifier, built.request, built.params);
            attempts.push({
              status: response.status,
              body: await readResponseBody(response, built.abort),
            });
          }
          expect(attempts.length).toBe(route.handlerMethods.length);
          expect(attempts.every((attempt) => [403, 404, 405].includes(attempt.status))).toBe(true);
          for (const attempt of attempts) {
            expectNoOrgBLeak(attempt.body, f.orgBSiteDomain, resourceFixtures!.orgB);
          }
          expect(await setup!.snapshotTenantResourceState(resourceFixtures!.orgB)).toBe(before);
        });
      }
    }

    // Query/body identifiers are a second tenant boundary, independent of path
    // params. Replace each declared request resource with a real org-B fixture
    // while keeping all path resources in org A. Every actual method must reject
    // the victim before any mutation, and no org-B marker may reach the response.
    for (const route of ROUTES) {
      for (const method of route.handlerMethods) {
        for (const spec of requestResourcesForRoute(route.httpPath, method)) {
          it(`${method} ${route.httpPath} - org A session vs org B ${spec.resource} in ${spec.location}.${spec.field}: denied`, async () => {
            const f = fixtures!;
            const before = await setup!.snapshotTenantResourceState(resourceFixtures!.orgB);
            const built = await buildSessionRequest(
              route.httpPath,
              route.paramNames,
              method,
              f.orgASessionToken,
              resourceFixtures!.orgA,
              crossTenantRequestOverrides(route.httpPath, spec, resourceFixtures!.orgB),
            );
            const response = await invokeRoute(route.specifier, built.request, built.params);
            const body = await readResponseBody(response, built.abort);
            expect(response.status).toBeGreaterThanOrEqual(400);
            expect(response.status).toBeLessThan(500);
            expectNoOrgBLeak(body, f.orgBSiteDomain, resourceFixtures!.orgB);
            expect(await setup!.snapshotTenantResourceState(resourceFixtures!.orgB)).toBe(before);
          });
        }
      }
    }

    for (const route of TOKEN_ROUTES) {
      for (const method of route.handlerMethods) {
        for (const spec of requestResourcesForRoute(route.httpPath, method)) {
          it(`${method} ${route.httpPath} - org A BA key vs org B ${spec.resource} in ${spec.location}.${spec.field}: denied`, async () => {
            const f = fixtures!;
            const before = await setup!.snapshotTenantResourceState(resourceFixtures!.orgB);
            const built = buildRequest(
              route.httpPath,
              route.paramNames,
              method,
              f.orgABaApiKey,
              resourceFixtures!.orgA,
              crossTenantRequestOverrides(route.httpPath, spec, resourceFixtures!.orgB),
            );
            const response = await invokeRoute(route.specifier, built.request, built.params);
            const body = await readResponseBody(response, built.abort);
            expect(response.status).toBeGreaterThanOrEqual(400);
            expect(response.status).toBeLessThan(500);
            expectNoOrgBLeak(body, f.orgBSiteDomain, resourceFixtures!.orgB);
            expect(await setup!.snapshotTenantResourceState(resourceFixtures!.orgB)).toBe(before);
          });
        }
      }
    }
  }

  if (runShard('3')) {
    for (const route of ROUTES.filter((r) => !isSiteScoped(r.httpPath))) {
      it(`GET ${route.httpPath} - org A signed session reaches auth wrapper without org B leak`, async () => {
        const f = fixtures!;
        const built = await buildSessionRequest(
          route.httpPath,
          route.paramNames,
          'GET',
          f.orgASessionToken,
          resourceFixtures!.orgA,
        );
        const res = await invokeRoute(route.specifier, built.request, built.params);
        expect(res.status).not.toBe(401);
        const body = await readResponseBody(res, built.abort);
        expectNoOrgBLeak(body, f.orgBSiteDomain, resourceFixtures!.orgB);
      });
    }

    for (const route of TOKEN_ROUTES.filter((r) => !isSiteScoped(r.httpPath))) {
      it(`GET ${route.httpPath} - org A key vs org B site: no leak`, async () => {
        const f = fixtures!;
        const built = buildRequest(
          route.httpPath,
          route.paramNames,
          'GET',
          f.orgAToken,
          resourceFixtures!.orgA,
        );
        const res = await invokeRoute(route.specifier, built.request, built.params);
        const body = await readResponseBody(res, built.abort);
        expect(res.status).not.toBe(401);
        expectNoOrgBLeak(body, f.orgBSiteDomain, resourceFixtures!.orgB);
      });
    }
  }

  if (runShard('4')) {
    it('GET /api/sites with org A key lists org A site, NEVER org B', async () => {
      const f = fixtures!;
      const { request, params } = buildRequest('/api/sites', [], 'GET', f.orgAToken, {});
      const res = await invokeRoute('@/routes/api/sites/index', request, params);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(f.orgASiteDomain);
      expect(body).not.toContain(f.orgBSiteDomain);
    });

    it('GET /api/overview with org A key carries org A site, NEVER org B', async () => {
      const f = fixtures!;
      const { request, params } = buildRequest('/api/overview', [], 'GET', f.orgAToken, {});
      const res = await invokeRoute('@/routes/api/overview', request, params);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(f.orgASiteDomain);
      expect(body).not.toContain(f.orgBSiteDomain);
    });

    // Positive control: org A's key reaches org A's OWN site (200). Proves the
    // suite isn't trivially all-404 - the key works, the route works, only the
    // CROSS-ORG direction is denied.
    it('GET /api/sites/$id with org A key vs org A OWN site: 200 (positive control)', async () => {
      const f = fixtures!;
      const request = new Request(`http://localhost/api/sites/${f.orgASiteId}`, {
        headers: { authorization: `Bearer ${f.orgAToken}` },
      });
      const res = await invokeRoute('@/routes/api/sites/$id', request, {
        id: String(f.orgASiteId),
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(f.orgASiteDomain);
    });

    it('GET /api/sites/$id with org A signed session reaches its own site', async () => {
      const f = fixtures!;
      const { request, params } = await buildSessionRequest(
        '/api/sites/$id',
        ['id'],
        'GET',
        f.orgASessionToken,
        { site: f.orgASiteId },
      );
      const res = await invokeRoute('@/routes/api/sites/$id', request, params);
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(f.orgASiteDomain);
      expect(body).not.toContain(f.orgBSiteDomain);
    });

    // Cross-org direct site access: org A key hitting org B's site directly must
    // be denied (403/404 - existence not leaked). This is the keystone assertion
    // for the §8.3.2 ① "org A key 打 org B 全部动词必须 403" property.
    it('GET /api/sites/$id with org A key vs org B site: denied (cross-org)', async () => {
      const f = fixtures!;
      const { request, params } = buildRequest(
        '/api/sites/$id',
        ['id'],
        'GET',
        f.orgAToken,
        resourceFixtures!.orgB,
      );
      const res = await invokeRoute('@/routes/api/sites/$id', request, params);
      expect([403, 404]).toContain(res.status);
      const body = await res.text();
      expect(body).not.toContain(f.orgBSiteDomain);
    });

    it('action reads and mutations cannot cross the direct org boundary', async () => {
      const f = fixtures!;
      const actionId = await setup!.seedApprovalAction(f.orgBId, f.orgBSiteId);
      const cases: Array<{
        route: string;
        method: 'GET' | 'PATCH' | 'DELETE' | 'POST';
        suffix?: string;
        body?: unknown;
      }> = [
        { route: '@/routes/api/actions/$id/index', method: 'GET' },
        {
          route: '@/routes/api/actions/$id/index',
          method: 'PATCH',
          body: { payloadJson: { title: 'stolen' } },
        },
        { route: '@/routes/api/actions/$id/index', method: 'DELETE' },
        { route: '@/routes/api/actions/$id/retry', method: 'POST', suffix: '/retry' },
        { route: '@/routes/api/actions/$id/run', method: 'POST', suffix: '/run' },
      ];

      for (const testCase of cases) {
        const request = new Request(
          `http://localhost/api/actions/${actionId}${testCase.suffix ?? ''}`,
          {
            method: testCase.method,
            headers: {
              authorization: `Bearer ${f.orgASendToken}`,
              ...(testCase.body ? { 'content-type': 'application/json' } : {}),
            },
            body: testCase.body ? JSON.stringify(testCase.body) : undefined,
          },
        );
        const response = await invokeRoute(testCase.route, request, { id: String(actionId) });
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain('ORG-B-SECRET-ACTION');
      }
    });

    it('keeps a local credential mutation when best-effort ledger audit fails', async () => {
      const f = fixtures!;
      const result = await setup!.forceTransactionalAuditFailure({
        orgId: f.orgAId,
        siteId: f.orgASiteId,
      });
      expect(result.failed).toBe(false);
      expect(result.after).toBe('MUST_ROLL_BACK_AUDIT_FAILURE');
    });

    it('browser session cannot read another org inbox thread by nested resource id', async () => {
      const f = fixtures!;
      const victim = await setup!.seedInboxMessage(f.orgBSiteId);
      const { request, params } = await buildSessionRequest(
        '/api/inbox/threads/$threadId',
        ['threadId'],
        'GET',
        f.orgASessionToken,
        { inbox_thread: victim.threadId },
      );
      const res = await invokeRoute('@/routes/api/inbox/threads/$threadId', request, params);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('ORG-SECRET-BODY');
    });

    it('browser session cannot inspect another org email connection uid', async () => {
      const f = fixtures!;
      const victimConnection = String(resourceFixtures!.orgB.connection);
      const { request, params } = await buildSessionRequest(
        '/api/email/connections/$connectionUid/resources',
        ['connectionUid'],
        'GET',
        f.orgASessionToken,
        { connection: victimConnection },
      );
      const res = await invokeRoute(
        '@/routes/api/email/connections/$connectionUid/resources',
        request,
        params,
      );
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(victimConnection);
    });

    it('browser session cannot revoke another org legacy token id', async () => {
      const f = fixtures!;
      const { request, params } = await buildSessionRequest(
        '/api/auth/tokens/$id',
        ['id'],
        'DELETE',
        f.orgASessionToken,
        { api_token: f.orgBLegacyTokenId },
      );
      const res = await invokeRoute('@/routes/api/auth/tokens/$id', request, params);
      expect(res.status).toBe(404);
    });

    it('cross-tenant probes never copy victim markers into audit metadata', async () => {
      expect(await setup!.countAuditMetadataMarker('ORG_B_RESOURCE_MARKER')).toBe(0);
      expect(await setup!.countAuditMetadataMarker('whsec_b_test_only')).toBe(0);
    });

    it('site moves re-home the agent graph, cancel inherited approvals, and null-org actions never execute', async () => {
      const f = fixtures!;
      const graph = await setup!.seedAgentMoveGraph(f.orgAId, f.orgAUserId);
      const { TenantDB } = await import('@/lib/db/tenant');
      const { executeAction } = await import('@/lib/agent-ops/executor');

      const moved = await TenantDB.forOrg(f.orgAId).moveSiteToOrg(graph.siteId, f.orgBId);
      expect(moved.agentRowsMoved).toBe(6);
      expect(moved.agentActionsCanceled).toBe(1);
      expect(await setup!.agentMoveGraphState(graph.siteId, graph.actionId)).toEqual({
        siteOrg: f.orgBId,
        sourceOrg: f.orgBId,
        eventOrg: f.orgBId,
        runOrg: f.orgBId,
        actionOrg: f.orgBId,
        actionState: 'canceled',
        knowledgeOrg: f.orgBId,
        conversationOrg: f.orgBId,
        gitSourceOrg: f.orgBId,
      });
      expect(await executeAction(graph.actionId)).toEqual({ status: 'not_claimed' });

      const nullOrgActionId = await setup!.seedNullOrgExecutableAction();
      expect(await executeAction(nullOrgActionId)).toEqual({ status: 'not_claimed' });
    });

    it('site moves preserve site-owned provider rows and invalidate provider OAuth drafts', async () => {
      const f = fixtures!;
      const graph = await setup!.seedSiteMoveOwnedProviderGraph(f.orgAId, f.orgAUserId);
      const { TenantDB } = await import('@/lib/db/tenant');

      const moved = await TenantDB.forOrg(f.orgAId).moveSiteToOrg(graph.siteId, f.orgBId);
      expect(moved).toMatchObject({
        providerRowsMoved: 3,
        providerOAuthSessionsCanceled: 3,
      });

      expect(await setup!.siteMoveOwnedProviderState(graph.siteId)).toEqual({
        siteOrg: f.orgBId,
        gscOrg: f.orgBId,
        gscProperty: graph.gscProperty,
        indexNowCredentialId: graph.indexNowCredentialId,
        indexNowCredentialOrg: f.orgBId,
        indexNowSubmissionOrg: f.orgBId,
        indexNowSubmissionStatus: 'accepted',
        indexNowSubmissionCount: 1,
        oauthSessions: 0,
      });
    });

    it('site moves reject Workspace-owned provider bindings with actionable 409 codes', async () => {
      const f = fixtures!;
      const { TenantDB } = await import('@/lib/db/tenant');
      const cases = [
        ['gsc', 'site_move_gsc_binding_attached'],
        ['bing', 'site_move_bing_binding_attached'],
        ['yandex', 'site_move_yandex_binding_attached'],
        ['github', 'site_move_github_binding_attached'],
        ['stripe', 'site_move_stripe_ownership_attached'],
      ] as const;

      for (const [provider, code] of cases) {
        const siteId = await setup!.seedSiteMoveWorkspaceProviderBlocker(
          f.orgAId,
          f.orgAUserId,
          provider,
        );
        await expect(
          TenantDB.forOrg(f.orgAId).moveSiteToOrg(siteId, f.orgBId),
        ).rejects.toMatchObject({ code, httpStatus: 409 });
        expect(await setup!.siteOrgId(siteId)).toBe(f.orgAId);
      }
    });

    it('site moves wait for a dispatching IndexNow submission', async () => {
      const f = fixtures!;
      const graph = await setup!.seedSiteMoveOwnedProviderGraph(f.orgAId, f.orgAUserId);
      await setup!.setSiteMoveIndexNowSubmissionStatus(graph.siteId, 'dispatching');
      const { TenantDB } = await import('@/lib/db/tenant');

      await expect(
        TenantDB.forOrg(f.orgAId).moveSiteToOrg(graph.siteId, f.orgBId),
      ).rejects.toMatchObject({
        code: 'site_move_indexnow_submission_in_progress',
        httpStatus: 409,
      });
      expect((await setup!.siteMoveOwnedProviderState(graph.siteId)).siteOrg).toBe(f.orgAId);
    });

    it('registers a move policy for every composite Site foreign key', async () => {
      const { SITE_MOVE_COMPOSITE_CONSTRAINTS } = await import('@/lib/db/tenant');
      expect(await setup!.siteMoveCompositeConstraintNames()).toEqual(
        [...SITE_MOVE_COMPOSITE_CONSTRAINTS].sort(),
      );
    });

    it('an actively running agent action blocks a site move atomically', async () => {
      const f = fixtures!;
      const graph = await setup!.seedAgentMoveGraph(f.orgAId, f.orgAUserId);
      await setup!.setAgentActionExecutionState(graph.actionId, 'running');
      const { TenantDB } = await import('@/lib/db/tenant');

      await expect(
        TenantDB.forOrg(f.orgAId).moveSiteToOrg(graph.siteId, f.orgBId),
      ).rejects.toMatchObject({
        code: 'agent_action_in_progress',
        httpStatus: 409,
      });

      const state = await setup!.agentMoveGraphState(graph.siteId, graph.actionId);
      expect(state.siteOrg).toBe(f.orgAId);
      expect(state.actionOrg).toBe(f.orgAId);
      expect(state.actionState).toBe('running');
    });

    it('serializes a concurrent action claim behind the move cancellation', async () => {
      const f = fixtures!;
      const graph = await setup!.seedAgentMoveGraph(f.orgAId, f.orgAUserId);
      const { TenantDB } = await import('@/lib/db/tenant');
      const { claimExecutableAction } = await import('@/lib/agent-ops/actions');
      await setup!.installActionCancelBarrier();
      const barrier = setup!.holdActionCancelBarrier();
      let movePromise: Promise<{
        agentActionsCanceled: number;
        agentRowsMoved: number;
      }> | null = null;
      try {
        await barrier.acquired;
        movePromise = TenantDB.forOrg(f.orgAId).moveSiteToOrg(graph.siteId, f.orgBId);
        await setup!.waitForMoveAtActionCancelBarrier();

        const claimPromise = claimExecutableAction(graph.actionId);
        // The cancellation UPDATE is paused before it can lock any target row.
        // Therefore this wait can only be caused by moveSiteToOrg's preceding
        // SELECT ... FOR UPDATE. The legacy "lock running rows only" protocol
        // lets this pending claim complete and deterministically fails here.
        await setup!.waitForActionClaimRowLock();
        barrier.release();
        await barrier.finished;

        const [moved, claim] = await Promise.all([movePromise, claimPromise]);
        expect(moved.agentActionsCanceled).toBe(1);
        expect(claim).toBeNull();
        expect((await setup!.agentMoveGraphState(graph.siteId, graph.actionId)).actionState).toBe(
          'canceled',
        );
      } finally {
        barrier.release();
        await barrier.finished;
        if (movePromise) await movePromise.catch(() => undefined);
        await setup!.removeActionCancelBarrier();
      }
    });

    it('rejects ambiguous site-scoped agent parent graphs before write or move', async () => {
      const f = fixtures!;
      const { upsertAgentEvent } = await import('@/lib/agent-ops/events');
      const { startAgentRun } = await import('@/lib/agent-ops/runs');
      const { createIssueAction } = await import('@/lib/agent-ops/actions');
      const { TenantDB } = await import('@/lib/db/tenant');

      const sourceId = await setup!.seedOrgLevelAgentSource(f.orgAId);
      await expect(
        upsertAgentEvent({
          orgId: f.orgAId,
          sourceId,
          sourceType: 'test',
          siteId: f.orgASiteId,
          idempotencyKey: `event-site-mismatch-${crypto.randomUUID()}`,
        }),
      ).rejects.toThrow('agent_event_source_site_mismatch');

      const orgEvent = await upsertAgentEvent({
        orgId: f.orgAId,
        sourceType: 'test',
        idempotencyKey: `org-event-${crypto.randomUUID()}`,
      });
      await expect(
        startAgentRun({
          orgId: f.orgAId,
          eventId: orgEvent.id,
          workflowType: 'test',
          siteId: f.orgASiteId,
        }),
      ).rejects.toThrow('agent_run_event_site_mismatch');

      const orgRun = await startAgentRun({
        orgId: f.orgAId,
        eventId: orgEvent.id,
        workflowType: 'test',
      });
      await expect(
        createIssueAction({
          orgId: f.orgAId,
          siteId: f.orgASiteId,
          createdByRunId: orgRun.id,
          actionType: 'apply_context_update',
          payloadJson: {},
        }),
      ).rejects.toThrow('agent_action_parent_site_mismatch');

      const legacyConflict = await setup!.seedAgentRunScopeConflict(f.orgAId, f.orgAUserId);
      await expect(
        TenantDB.forOrg(f.orgAId).moveSiteToOrg(legacyConflict.siteId, f.orgBId),
      ).rejects.toMatchObject({
        code: 'agent_graph_scope_conflict',
        httpStatus: 409,
      });
    });

    it('account deletion preview is current-user scoped and blocks sole owners', async () => {
      const f = fixtures!;
      const seeded = await setup!.seedAccountDeletionPreviewFixture(
        f.orgAId,
        f.orgBId,
        f.orgAUserId,
      );
      const { buildAccountDeletionPreview } = await import('@/lib/account-deletion');

      const blocked = await buildAccountDeletionPreview(seeded.userId);
      expect(blocked).not.toBeNull();
      expect(blocked!.memberships.map((workspace) => workspace.id).sort()).toEqual(
        [seeded.orgAId, seeded.orgBId].sort(),
      );
      const ownerWorkspace = blocked!.memberships.find(
        (workspace) => workspace.id === seeded.orgAId,
      );
      expect(ownerWorkspace).toMatchObject({
        role: 'owner',
        ownerCount: 1,
        requiresOwnershipTransfer: true,
      });
      expect(ownerWorkspace!.siteCount).toBeGreaterThanOrEqual(1);
      expect(
        blocked!.memberships.find((workspace) => workspace.id === seeded.orgBId),
      ).toMatchObject({
        role: 'member',
        ownerCount: 1,
        requiresOwnershipTransfer: false,
      });
      expect(blocked!.ownershipGatePassed).toBe(false);
      expect(blocked!.blocker).toEqual({
        code: 'ownership_transfer_required',
        workspaceCount: 1,
      });
      expect(blocked!.personalIdentity).toMatchObject({
        activeSessionCount: 1,
        providerAccountCount: 1,
      });
      expect(blocked!.personalIdentity.signInMethods).toContain('google');
      expect(blocked!.preservedWorkspaceData).toEqual({
        sites: true,
        analytics: true,
        inbox: true,
        billingFacts: true,
        integrations: true,
        apiKeys: true,
        auditHistory: true,
      });

      await setup!.addAccountDeletionSecondOwner(seeded.orgAId, seeded.secondOwnerId);
      const transferable = await buildAccountDeletionPreview(seeded.userId);
      expect(transferable!.ownershipGatePassed).toBe(true);
      expect(transferable!.blocker).toBeNull();
      expect(
        transferable!.memberships.find((workspace) => workspace.id === seeded.orgAId),
      ).toMatchObject({
        ownerCount: 2,
        requiresOwnershipTransfer: false,
      });
    });

    it('audit stamping and readback are org/site-scoped end to end', async () => {
      const f = fixtures!;
      const { logAudit } = await import('@/lib/audit');
      const { AUDIT_EVENT_TEST_ACTIONS } = await import('@/db/schema');
      await logAudit({
        user: { userId: f.orgAUserId, email: 'a@cross-tenant.test' },
        req: {
          org: { orgId: f.orgAId },
          apiKey: { id: 'cross-tenant-audit-key', scope: 'write' },
        },
        siteId: f.orgASiteId,
        action: AUDIT_EVENT_TEST_ACTIONS[0],
        targetType: 'site',
        targetId: f.orgASiteId,
      });

      const { request, params } = buildRequest('/api/sites/$id/audit', ['id'], 'GET', f.orgAToken, {
        ...resourceFixtures!.orgA,
        site: f.orgASiteId,
      });
      const res = await invokeRoute('@/routes/api/sites/$id/audit', request, params);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        entries: Array<{
          action: string;
          api_key_id: string | null;
          scope: string | null;
          site_id: number | null;
        }>;
      };
      expect(body.entries).toContainEqual(
        expect.objectContaining({
          action: 'cross_tenant.audit_probe',
          api_key_id: 'cross-tenant-audit-key',
          scope: 'write',
          site_id: f.orgASiteId,
        }),
      );
    });

    // Negative `?limit` regression: the route's old `Math.min(parseInt(...) ||
    // 200, 1000)` clamp had no lower bound, so `?limit=-5` was passed straight to
    // the SQL `LIMIT` clause. PG 17 rejects a negative `LIMIT` with `LIMIT must
    // not be negative` (verified against postgres:17-alpine — only NULL, not
    // negative, means "no limit"; the bug report's "returns the whole partition"
    // framing is a misquote), so the buggy path surfaced as an unhandled 500.
    // The fix lower-bounds to 1 (`Math.min(Math.max(_, 1), 1000)`) and the DB
    // layer also clamps at the SQL boundary (`LIMIT GREATEST(_, 1)`). Seed
    // strictly more than 1000 rows so the negative path (buggy: 500; fixed: 1)
    // and the upper cap (>1000 -> 1000) are both exercised. (run: `bun run
    // test:tenant:disposable`)
    it('GET /api/sites/$id/audit clamps limit to [1,1000] (negative cannot bypass the 1000 cap)', async () => {
      const f = fixtures!;
      // Seed 1001 rows so the partition strictly exceeds the 1000 ceiling.
      const marker = `cross_tenant.audit_limit_probe_site${f.orgASiteId}`;
      await setup!.seedLedgerEvents({
        orgId: f.orgAId,
        siteId: f.orgASiteId,
        count: 1001,
        action: marker,
      });

      const auditUrl = (limit: string | null) => {
        const base = `http://localhost/api/sites/${f.orgASiteId}/audit`;
        return limit == null ? base : `${base}?limit=${encodeURIComponent(limit)}`;
      };
      const auditGet = async (limit: string | null) => {
        const res = await invokeRoute(
          '@/routes/api/sites/$id/audit',
          new Request(auditUrl(limit), {
            method: 'GET',
            headers: { authorization: `Bearer ${f.orgAToken}` },
          }),
          { id: String(f.orgASiteId) },
        );
        expect(res.status).toBe(200);
        return (await res.json()) as { entries: Array<{ action: string }> };
      };

      // Negative limit must NOT surface as a 500 (the buggy path). The fix
      // clamps it to the lower bound (1) and returns a clean, bounded response.
      const neg = await auditGet('-5');
      expect(neg.entries).toHaveLength(1);
      expect(neg.entries.every((e) => e.action === marker)).toBe(true);

      // Small positive limit honors the requested count.
      const small = await auditGet('5');
      expect(small.entries).toHaveLength(5);

      // Limit above the 1000 ceiling is capped to 1000 (upper bound intact).
      const aboveCeiling = await auditGet('1001');
      expect(aboveCeiling.entries).toHaveLength(1000);

      // Zero and non-numeric fall back to the default (200), never to a 500.
      const zero = await auditGet('0');
      expect(zero.entries).toHaveLength(200);
      const nan = await auditGet('not-a-number');
      expect(nan.entries).toHaveLength(200);
    });

    it('Resend terminal readback is org-bound and never regresses on out-of-order webhooks', async () => {
      const f = fixtures!;
      const providerMessageId = `resend-ct-${f.orgASiteId}`;
      const deliveryUid = await setup!.seedOutboundDelivery(
        f.orgAId,
        f.orgASiteId,
        providerMessageId,
      );
      const { recordResendDeliveryEvent } = await import('@/lib/email-integrations/webhooks');

      expect(
        await recordResendDeliveryEvent(f.orgBId, {
          type: 'email.bounced',
          created_at: '2026-08-01T12:00:00.000Z',
          data: { email_id: providerMessageId },
        }),
      ).toEqual({ matched: 0, status: 'bounced' });

      expect(
        (
          await recordResendDeliveryEvent(f.orgAId, {
            type: 'email.delivered',
            created_at: '2026-08-01T12:00:00.000Z',
            data: { email_id: providerMessageId },
          })
        ).matched,
      ).toBe(1);
      expect(
        (
          await recordResendDeliveryEvent(f.orgAId, {
            type: 'email.delivered',
            created_at: '2026-08-01T12:00:00.000Z',
            data: { email_id: providerMessageId },
          })
        ).matched,
      ).toBe(0);
      expect(
        (
          await recordResendDeliveryEvent(f.orgAId, {
            type: 'email.bounced',
            created_at: '2026-08-01T12:00:00.000Z',
            data: { email_id: providerMessageId },
          })
        ).matched,
      ).toBe(1);
      expect(
        (
          await recordResendDeliveryEvent(f.orgAId, {
            type: 'email.delivered',
            created_at: '2026-08-01T12:00:00.000Z',
            data: { email_id: providerMessageId },
          })
        ).matched,
      ).toBe(0);
      expect(
        (
          await recordResendDeliveryEvent(f.orgAId, {
            type: 'email.bounced',
            created_at: '2026-08-01T11:00:00.000Z',
            data: { email_id: providerMessageId },
          })
        ).matched,
      ).toBe(0);
      expect(await setup!.outboundDeliveryProviderEvent(deliveryUid)).toEqual({
        status: 'bounced',
        at: new Date('2026-08-01T12:00:00.000Z'),
        providerMessageId,
        threadStatus: 'open',
        unreadForOps: true,
      });

      expect(
        (
          await recordResendDeliveryEvent(
            f.orgAId,
            {
              type: 'email.bounced',
              created_at: '2026-08-01T13:00:00.000Z',
              data: { email_id: providerMessageId },
            },
            { eventId: 'svix-terminal-1' },
          )
        ).matched,
      ).toBe(1);
      expect(
        (
          await recordResendDeliveryEvent(
            f.orgAId,
            {
              type: 'email.bounced',
              created_at: '2026-08-01T14:00:00.000Z',
              data: { email_id: providerMessageId },
            },
            { eventId: 'svix-terminal-1' },
          )
        ).matched,
      ).toBe(0);
      expect(
        (
          await recordResendDeliveryEvent(
            f.orgAId,
            {
              type: 'email.failed',
              data: { email_id: providerMessageId },
            },
            { eventId: 'svix-terminal-missing-time' },
          )
        ).matched,
      ).toBe(0);
      expect(await setup!.outboundDeliveryProviderEvent(deliveryUid)).toEqual({
        status: 'bounced',
        at: new Date('2026-08-01T13:00:00.000Z'),
        providerMessageId,
        threadStatus: 'open',
        unreadForOps: true,
      });
    });

    it('Resend delivery tags close the webhook-before-send-response race without crossing orgs', async () => {
      const f = fixtures!;
      const deliveryUid = await setup!.seedOutboundDelivery(f.orgAId, f.orgASiteId, null);
      const providerMessageId = `resend-race-${f.orgASiteId}`;
      const { recordResendDeliveryEvent } = await import('@/lib/email-integrations/webhooks');
      const payload = {
        type: 'email.delivered',
        created_at: '2026-08-01T14:00:00.000Z',
        data: {
          email_id: providerMessageId,
          tags: { arcops_delivery: deliveryUid },
        },
      };

      expect((await recordResendDeliveryEvent(f.orgBId, payload)).matched).toBe(0);
      expect((await recordResendDeliveryEvent(f.orgAId, payload)).matched).toBe(1);
      expect(await setup!.outboundDeliveryProviderEvent(deliveryUid)).toEqual({
        status: 'delivered',
        at: new Date('2026-08-01T14:00:00.000Z'),
        providerMessageId,
        threadStatus: 'waiting',
        unreadForOps: false,
      });

      expect(
        (
          await recordResendDeliveryEvent(f.orgAId, {
            ...payload,
            created_at: '2026-08-01T15:00:00.000Z',
            data: { ...payload.data, email_id: 'different-provider-message' },
          })
        ).matched,
      ).toBe(0);
    });

    it('Resend terminal readback reconciles an ambiguous provider acceptance', async () => {
      const f = fixtures!;
      const deliveryUid = await setup!.seedOutboundDelivery(
        f.orgAId,
        f.orgASiteId,
        null,
        'resend unknown convergence',
        'unknown',
      );
      const providerMessageId = `resend-unknown-${f.orgASiteId}`;
      const { recordResendDeliveryEvent } = await import('@/lib/email-integrations/webhooks');

      expect(
        (
          await recordResendDeliveryEvent(f.orgAId, {
            type: 'email.delivered',
            created_at: '2026-08-01T16:00:00.000Z',
            data: {
              email_id: providerMessageId,
              tags: { arcops_delivery: deliveryUid },
            },
          })
        ).matched,
      ).toBe(1);
      expect(await setup!.outboundDeliveryStatus(deliveryUid)).toBe('sent');
      expect(await setup!.outboundDeliveryProviderEvent(deliveryUid)).toEqual({
        status: 'delivered',
        at: new Date('2026-08-01T16:00:00.000Z'),
        providerMessageId,
        threadStatus: 'waiting',
        unreadForOps: false,
      });
    });

    it('unknown delivery retry requires an explicit duplicate-risk confirmation', async () => {
      const f = fixtures!;
      const deliveryUid = await setup!.seedOutboundDelivery(
        f.orgAId,
        f.orgASiteId,
        null,
        'explicit duplicate-risk retry',
        'unknown',
      );
      const invokeRetry = (confirmDuplicateRisk: boolean) =>
        invokeRoute(
          '@/routes/api/sites/$id/inbox/deliveries/$deliveryUid/retry',
          new Request(
            `http://localhost/api/sites/${f.orgASiteId}/inbox/deliveries/${deliveryUid}/retry`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${f.orgASendToken}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ confirmDuplicateRisk }),
            },
          ),
          { id: String(f.orgASiteId), deliveryUid },
        );

      const denied = await invokeRetry(false);
      expect(denied.status).toBe(409);
      expect(await setup!.outboundDeliveryStatus(deliveryUid)).toBe('unknown');

      const accepted = await invokeRetry(true);
      expect(accepted.status).toBe(202);
      expect(((await accepted.json()) as { delivery: { status: string } }).delivery.status).toBe(
        'queued',
      );
    });

    // Write/send verbs: org A's READ key must be denied (insufficient_scope 403)
    // even on org A's OWN site - and a write-scope org A key hitting org B's site
    // is denied cross-org (404). Proves write verbs don't widen the tenant hole.
    it('POST inbox reply with org A READ key: 403 insufficient_scope', async () => {
      const f = fixtures!;
      const { request, params } = buildRequest(
        '/api/sites/$id/inbox/threads/$threadId/reply',
        ['id', 'threadId'],
        'POST',
        f.orgAToken,
        resourceFixtures!.orgA, // own resources - only the scope gate may reject
      );
      const res = await invokeRoute(
        '@/routes/api/sites/$id/inbox/threads/$threadId/reply',
        request,
        params,
      );
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).toContain('insufficient_scope');
    });

    // Real-endpoint audit e2e (§8.3.2 ③): a write performed via a real route
    // (POST /api/sites with the send key, whose scope implies write) stamps an
    // audit_events row that the org/site-scoped audit READ endpoint returns -
    // carrying org A's api_key_id + the key's scope. Proves the write path's
    // logAudit(req, siteId) wiring end to end (a real endpoint, not a synthetic
    // logAudit call). logAudit is fire-and-forget, so the read polls briefly.
    it('POST /api/sites (send key) -> audit row readable via route (real-endpoint e2e)', async () => {
      const f = fixtures!;
      const domain = `ct-e2e-${f.orgASiteId}.test`;
      const createReq = new Request('http://localhost/api/sites', {
        method: 'POST',
        headers: { authorization: `Bearer ${f.orgASendToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ domain, name: 'CT E2E' }),
      });
      const res = await invokeRoute('@/routes/api/sites/index', createReq, {});
      expect(res.status).toBe(201);
      const created = (await res.json()) as { site?: { id?: number } };
      const newSiteId = created.site?.id;
      expect(newSiteId).toBeTruthy();

      let entry:
        | {
            org_id: string | null;
            api_key_id: string | null;
            scope: string | null;
            site_id: number | null;
          }
        | undefined;
      for (let i = 0; i < 20 && !entry; i++) {
        // Read directly from audit_events (the route response omits org_id; the
        // direct read verifies the org_id attribution column too).
        const rows = await setup!.auditEventsForSite(newSiteId!);
        entry = rows.find((e) => e.action === 'site.created');
        if (!entry) await new Promise((r) => setTimeout(r, 25));
      }
      expect(entry, 'site.created audit row missing').toBeTruthy();
      expect(entry!.org_id).toBe(f.orgAId);
      expect(entry!.api_key_id).toBe(String(f.orgASendTokenId));
      expect(entry!.scope).toBe('send');
      expect(entry!.site_id).toBe(newSiteId!);
    });

    // Nested-resource probe with a REAL secondary id (KEH-277). The generic
    // walk above substitutes the org-B site id for every $param, so
    // $messageId is never a real message - the route 404s at the ownership
    // check either way and a missing org guard would go unnoticed. Seed a real
    // org-B message and hit the body route with org A's key: must be denied
    // (404, no existence leak), and org A's OWN message must still read (200).
    it('GET inbox message body: org A key vs org B message denied; own org reads full body', async () => {
      const f = fixtures!;
      const orgBMsg = await setup!.seedInboxMessage(f.orgBSiteId);
      const crossReq = new Request(
        `http://localhost/api/sites/${f.orgBSiteId}/inbox/messages/${orgBMsg.messageId}/body`,
        { headers: { authorization: `Bearer ${f.orgAToken}` } },
      );
      const crossRes = await invokeRoute(
        '@/routes/api/sites/$id/inbox/messages/$messageId/body',
        crossReq,
        { id: String(f.orgBSiteId), messageId: String(orgBMsg.messageId) },
      );
      expect([403, 404]).toContain(crossRes.status);
      expect(await crossRes.text()).not.toContain('ORG-SECRET-BODY');

      const orgAMsg = await setup!.seedInboxMessage(f.orgASiteId);
      const ownReq = new Request(
        `http://localhost/api/sites/${f.orgASiteId}/inbox/messages/${orgAMsg.messageId}/body`,
        { headers: { authorization: `Bearer ${f.orgAToken}` } },
      );
      const ownRes = await invokeRoute(
        '@/routes/api/sites/$id/inbox/messages/$messageId/body',
        ownReq,
        { id: String(f.orgASiteId), messageId: String(orgAMsg.messageId) },
      );
      expect(ownRes.status).toBe(200);
      const ownBody = (await ownRes.json()) as {
        text: string | null;
        text_source: string;
        truncated: boolean;
      };
      expect(ownBody.text).toContain('ORG-SECRET-BODY');
      expect(ownBody.text_source).toBe('body');
      expect(ownBody.truncated).toBe(false);

      // Legacy row (body columns NULL): the route must NOT silently pass the
      // 500-char snippet off as the full body - it says so explicitly.
      const legacyMsg = await setup!.seedInboxMessage(f.orgASiteId, { withBody: false });
      const legacyReq = new Request(
        `http://localhost/api/sites/${f.orgASiteId}/inbox/messages/${legacyMsg.messageId}/body`,
        { headers: { authorization: `Bearer ${f.orgAToken}` } },
      );
      const legacyRes = await invokeRoute(
        '@/routes/api/sites/$id/inbox/messages/$messageId/body',
        legacyReq,
        { id: String(f.orgASiteId), messageId: String(legacyMsg.messageId) },
      );
      expect(legacyRes.status).toBe(200);
      const legacyBody = (await legacyRes.json()) as {
        text: string | null;
        text_source: string;
        truncated: boolean;
      };
      expect(legacyBody.text).toBe('probe snippet');
      expect(legacyBody.text_source).toBe('snippet_fallback');
      expect(legacyBody.truncated).toBe(true);
    }, 120_000);

    it('runs the P0 growth loop through real routes and real Postgres facts', async () => {
      const f = fixtures!;
      const siteId = await setup!.seedGrowthLoopSite(f.orgAId, f.orgAUserId);
      const token = f.orgASendToken;
      let writeOrdinal = 0;
      const call = async (
        specifier: string,
        path: string,
        method: HttpMethod,
        body?: unknown,
        params: Record<string, string> = { id: String(siteId) },
        key?: string,
      ) => {
        writeOrdinal += 1;
        const request = new Request(`http://localhost${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(method === 'GET'
              ? {}
              : { 'idempotency-key': key ?? `ct-growth-${siteId}-${writeOrdinal}` }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return invokeRoute(specifier, request, params);
      };

      const userExternalId = 'ct-growth-user';
      const accountExternalId = 'ct-growth-account';
      const visitorId = 'ct-growth-visitor';
      const sessionId = 'ct-growth-session';

      const identityPayload = {
        user: {
          id: userExternalId,
          email: 'growth@cross-tenant.test',
          traits: { role: 'founder' },
        },
        account: {
          id: accountExternalId,
          name: 'CT Growth Account',
          plan: 'pro',
          role: 'owner',
        },
        visitor_id: visitorId,
        session_id: sessionId,
      };
      const identityRes = await call(
        '@/routes/api/sites/$id/growth/identity',
        `/api/sites/${siteId}/growth/identity`,
        'POST',
        identityPayload,
        { id: String(siteId) },
        'ct-growth-identity-replay',
      );
      expect(identityRes.status).toBe(200);
      const identityReplayRes = await call(
        '@/routes/api/sites/$id/growth/identity',
        `/api/sites/${siteId}/growth/identity`,
        'POST',
        identityPayload,
        { id: String(siteId) },
        'ct-growth-identity-replay',
      );
      expect(identityReplayRes.status).toBe(200);
      expect(await identityReplayRes.json()).toEqual(await identityRes.clone().json());

      // G6 agent contract: standard initialization works even though the route is
      // intentionally stateless; read keys expose/call only read tools; send keys
      // expose the write surface; tenant checks survive MCP.
      const initialized = await invokeMcp(
        f.orgAToken,
        'initialize',
        {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'arcops-cross-tenant-suite', version: '1.0.0' },
        },
        'init',
      );
      expect(initialized.response.status).toBe(200);
      expect(initialized.message.result).toEqual(
        expect.objectContaining({
          protocolVersion: expect.any(String),
          serverInfo: expect.objectContaining({ name: 'arcops' }),
          capabilities: expect.objectContaining({ tools: expect.any(Object) }),
        }),
      );

      const readTools = await invokeMcp(f.orgAToken, 'tools/list', {}, 'read-list');
      expect(readTools.response.status).toBe(200);
      const readToolNames = (readTools.message.result?.tools ?? []).map(
        (tool: { name: string }) => tool.name,
      );
      expect(readToolNames).toContain('integration_list');
      expect(readToolNames).toContain('integration_doctor');
      expect(readToolNames).not.toContain('propose_context_update');

      const mcpSites = await invokeMcp(
        f.orgAToken,
        'tools/call',
        { name: 'list_sites', arguments: {} },
        'list-sites',
      );
      const mcpSitesText =
        mcpSites.message.result?.content?.find(
          (part: { type: string; text?: string }) => part.type === 'text',
        )?.text ?? '';
      expect(mcpSitesText).toContain(f.orgASiteDomain);
      expect(mcpSitesText).not.toContain(f.orgBSiteDomain);

      const crossOrgContext = await invokeMcp(
        f.orgAToken,
        'tools/call',
        {
          name: 'get_site_context',
          arguments: { siteId: f.orgBSiteId },
        },
        'cross-org-context',
      );
      expect(crossOrgContext.message.result).toEqual(
        expect.objectContaining({
          isError: true,
        }),
      );
      expect(JSON.stringify(crossOrgContext.message)).not.toContain(f.orgBSiteDomain);
      expect(
        await setup!.countMcpToolCalls({
          orgId: f.orgAId,
          siteId: f.orgBSiteId,
          tool: 'get_site_context',
        }),
      ).toBe(0);

      const crossOrgIntegrations = await invokeMcp(
        f.orgAToken,
        'tools/call',
        {
          name: 'integration_list',
          arguments: { siteId: f.orgBSiteId },
        },
        'cross-org-integrations',
      );
      expect(crossOrgIntegrations.message.result).toEqual(
        expect.objectContaining({ isError: true }),
      );
      expect(JSON.stringify(crossOrgIntegrations.message)).not.toContain(f.orgBSiteDomain);

      const crossOrgIntegrationDoctor = await invokeMcp(
        f.orgAToken,
        'tools/call',
        {
          name: 'integration_doctor',
          arguments: { provider: 'email', siteId: f.orgBSiteId },
        },
        'cross-org-integration-doctor',
      );
      expect(crossOrgIntegrationDoctor.message.result).toEqual(
        expect.objectContaining({ isError: true }),
      );
      expect(JSON.stringify(crossOrgIntegrationDoctor.message)).not.toContain(f.orgBSiteDomain);

      const ownGrantIntegrationDoctor = await invokeMcp(
        f.orgAToken,
        'tools/call',
        {
          name: 'integration_doctor',
          arguments: { provider: 'email', grantUid: resourceFixtures!.orgA.grant },
        },
        'own-grant-integration-doctor',
      );
      expect(ownGrantIntegrationDoctor.message.result).not.toEqual(
        expect.objectContaining({ isError: true }),
      );

      const crossOrgGrantIntegrationDoctor = await invokeMcp(
        f.orgAToken,
        'tools/call',
        {
          name: 'integration_doctor',
          arguments: { provider: 'email', grantUid: resourceFixtures!.orgB.grant },
        },
        'cross-org-grant-integration-doctor',
      );
      expect(crossOrgGrantIntegrationDoctor.message.result).toEqual(
        expect.objectContaining({ isError: true }),
      );
      expect(JSON.stringify(crossOrgGrantIntegrationDoctor.message)).not.toContain(
        resourceFixtures!.orgB.grant,
      );

      const sendTools = await invokeMcp(f.orgASendToken, 'tools/list', {}, 'send-list');
      const sendToolNames = (sendTools.message.result?.tools ?? []).map(
        (tool: { name: string }) => tool.name,
      );
      expect(sendToolNames).toContain('propose_context_update');

      for (const [nextVisitorId, nextAccountId] of [
        ['ct-growth-visitor-2', 'ct-growth-account-2'],
        ['ct-growth-visitor-3', accountExternalId],
      ] as const) {
        const res = await call(
          '@/routes/api/sites/$id/growth/identity',
          `/api/sites/${siteId}/growth/identity`,
          'POST',
          {
            user: { id: userExternalId, email: 'growth@cross-tenant.test' },
            account: { id: nextAccountId, role: 'owner' },
            visitor_id: nextVisitorId,
          },
        );
        expect(res.status).toBe(200);
      }
      const identityOverviewRes = await call(
        '@/routes/api/sites/$id/growth/identity',
        `/api/sites/${siteId}/growth/identity`,
        'GET',
      );
      expect(identityOverviewRes.status).toBe(200);
      expect((await identityOverviewRes.json()) as { identity: unknown }).toEqual({
        identity: expect.objectContaining({
          counts: expect.objectContaining({
            users: 1,
            accounts: 2,
            memberships: 2,
            linked_visitors: 3,
          }),
        }),
      });
    }, 300_000);

    it('cascades growth residue on site delete', async () => {
      const f = fixtures!;
      const siteId = await setup!.seedDisposableGrowthSite(f.orgAId, f.orgAUserId);
      expect(await setup!.deleteSiteAndCountGrowthResidue(siteId)).toEqual({
        deleted: 1,
        residue: 0,
      });
    }, 120_000);
  }
});
