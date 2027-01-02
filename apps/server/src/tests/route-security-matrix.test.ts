import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

// Ensure transitive imports of `@/db/client` can load cleanly in DB-less CI unit
// test runs without touching a live database (all handlers below receive mocks).
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/arcops_test_local';
}

const { normalizeAuthReturnTo } = await import('@/lib/auth-routing');
const { withBaSession } = await import('@/lib/ba-session');
const { emailReturnToSchema, normalizeEmailReturnTo } =
  await import('@/lib/email-integrations/contracts');
const { normalizeInspectDomain } = await import('@/lib/site-inspector');
const { createResendCompatWebhookHandler } = await import('@/routes/api/inbox/webhook/$siteId');
const { createDiscordBotActivateHandler } =
  await import('@/routes/api/sites/$id/discord/bots/$botId/activate');
const { createDiscordBotItemHandler } =
  await import('@/routes/api/sites/$id/discord/bots/$botId/index');
const { createDiscordBotTicketPanelHandler } =
  await import('@/routes/api/sites/$id/discord/bots/$botId/ticket-panel');
const { createDiscordBotsHandler } = await import('@/routes/api/sites/$id/discord/bots/index');
const { createPutPolicyHandler } = await import('@/routes/api/sites/$id/facts/policies/$slug');
const { createPushFactsHandler } = await import('@/routes/api/sites/$id/facts/push');
const { createTelegramBotActivateHandler } =
  await import('@/routes/api/sites/$id/telegram/bots/$botId/activate');
const { createTelegramBotsHandler } = await import('@/routes/api/sites/$id/telegram/bots/index');
const { buildEmailFrameSrcdoc } = await import('@/ui/email-html-frame');

const SERVER_SRC_DIR = resolve(import.meta.dir, '..');
const API_ROUTES_DIR = join(SERVER_SRC_DIR, 'routes', 'api');

const STANDARD_AUTH_WRAPPER_RE = /\b(withAuth|withAuthOrToken|defineSiteRoute|withBaSession)\b/;

/**
 * Layer 1 security invariant: every route file under `src/routes/api/**` must
 * either use a standard auth wrapper OR be explicitly registered here with its
 * documented authentication / public-exposure contract. Adding an unreviewed
 * raw API route fails CI immediately.
 */
const CUSTOM_API_ROUTE_MANIFEST: Record<string, string> = {
  '$.ts': 'catch-all 404 handler for unknown /api/* paths',
  'auth/$.ts':
    'Better Auth router with explicit blocklist for native api-key and org update/delete',
  'auth/account-deletion/confirm.ts': 'single-use signed account-deletion confirmation token',
  'billing/webhook.ts': 'Stripe platform billing webhook verified by HMAC signature',
  'collect.ts': 'public analytics beacon gated by site allowed_origins and proxy HMAC',
  'email/webhooks/cloudflare/$connectionUid.ts':
    'Cloudflare inbound email webhook with HMAC verification',
  'email/webhooks/resend/$connectionUid.ts':
    'Resend v2 inbound webhook with Svix HMAC + connection binding',
  'github/webhook.ts': 'GitHub App webhook verified by HMAC-SHA256',
  'inbox/telegram/webhook/$botUid.ts': 'Telegram bot webhook verified by per-bot secret token',
  'inbox/webhook/$siteId.ts':
    'Legacy Resend compatibility webhook verified by per-site Svix secret + pinned route',
  'inbox/webhook/generic.ts': 'Generic inbound email webhook verified by HMAC/Bearer/API-key',
  'inbox/webhook.ts': 'Cloudflare inbox ingest webhook verified by shared secret',
  'mcp/connector.ts': 'MCP OAuth 2.1 endpoint verified by SHA-256 bearer token + RFC 8707 audience',
  'mcp.ts': 'MCP API-key endpoint verified by resolveApiKey + read scope',
  'payments/webhook/$siteId.ts':
    'Per-site generic payments webhook verified by per-site HMAC secret',
  'public/shared-reports/$token.ts':
    'Read-only shared report endpoint verified by high-entropy share token',
  'stripe/webhook/$siteId.ts': 'Per-site Stripe webhook verified by Stripe signature',
  'widget/events.ts': 'Web widget SSE stream verified by HMAC bearer token',
  'widget/guest-session.ts':
    'Web widget guest session minting gated by site public key + allowedOrigins',
  'widget/logo.ts': 'Public site widget brand logo proxy',
  'widget/session.ts': 'Web widget verified customer session minting gated by HMAC signature',
  'widget/threads/$threadId/index.ts': 'Web widget thread read verified by widget bearer token',
  'widget/threads/$threadId/messages/$messageId/attachments/$idx.ts':
    'Web widget attachment read verified by widget bearer token',
  'widget/threads/$threadId/messages.ts': 'Web widget message send verified by widget bearer token',
  'widget/threads/index.ts': 'Web widget thread list/create verified by widget bearer token',
};

const ADMIN_GATED_ROUTES = [
  'routes/api/sites/$id/widget/index.ts',
  'routes/api/sites/$id/widget/rotate-secret.ts',
  'routes/api/sites/$id/telegram/bots/index.ts',
  'routes/api/sites/$id/telegram/bots/$botId/index.ts',
  'routes/api/sites/$id/telegram/bots/$botId/activate.ts',
  'routes/api/sites/$id/discord/bots/index.ts',
  'routes/api/sites/$id/discord/bots/$botId/index.ts',
  'routes/api/sites/$id/discord/bots/$botId/activate.ts',
  'routes/api/sites/$id/discord/bots/$botId/ticket-panel.ts',
  'routes/api/sites/$id/facts/policies/$slug.ts',
  'routes/api/sites/$id/facts/push.ts',
  'routes/api/sites/$id/stripe-diagnose.ts',
  'routes/api/sites/$id/move.ts',
];

const ADMIN_OR_CREATOR_KEY_GATED_ROUTES = [
  'routes/api/webhook-endpoints/index.ts',
  'routes/api/webhook-endpoints/$id.ts',
];

function walkApiRoutes(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkApiRoutes(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function mockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 200,
    body: null,
    headers: {},
  };
  return {
    out,
    res: {
      setHeader(k: string, v: string) {
        out.headers[k] = v;
      },
      status(code: number) {
        out.statusCode = code;
        return this;
      },
      json(body: any) {
        out.body = body;
        return this;
      },
    } as any,
  };
}

describe('Layer 1: Full-route API auth & RBAC inventory guard', () => {
  it('ensures every route under src/routes/api/** uses a standard auth wrapper or is explicitly allowlisted', () => {
    const files = walkApiRoutes(API_ROUTES_DIR);
    expect(files.length).toBeGreaterThan(200);

    const unregistered: string[] = [];
    const customSeen = new Set<string>();

    for (const file of files) {
      const rel = relative(API_ROUTES_DIR, file);
      const src = readFileSync(file, 'utf8');
      if (STANDARD_AUTH_WRAPPER_RE.test(src)) continue;
      customSeen.add(rel);
      if (!(rel in CUSTOM_API_ROUTE_MANIFEST)) {
        unregistered.push(rel);
      }
    }

    const staleManifestEntries = Object.keys(CUSTOM_API_ROUTE_MANIFEST).filter(
      (entry) => !customSeen.has(entry),
    );

    expect(unregistered).toEqual([]);
    expect(staleManifestEntries).toEqual([]);
  });

  it('enforces workspace-admin checks on all admin-sensitive mutation and diagnostic routes', () => {
    const missing: string[] = [];
    for (const rel of ADMIN_GATED_ROUTES) {
      const src = readFileSync(join(SERVER_SRC_DIR, rel), 'utf8');
      if (!src.includes('requireCurrentOrgAdminActor') && !src.includes('requireOrgAdminActor')) {
        missing.push(rel);
      }
    }
    for (const rel of ADMIN_OR_CREATOR_KEY_GATED_ROUTES) {
      const src = readFileSync(join(SERVER_SRC_DIR, rel), 'utf8');
      if (!src.includes('requireCurrentOrgAdminOrAdminApiKeyActor')) {
        missing.push(rel);
      }
    }
    expect(missing).toEqual([]);
  });

  it('requireCurrentOrgAdminOrAdminApiKeyActor only permits unrestricted write/send BA keys with live owner/admin creator', async () => {
    const { requireCurrentOrgAdminOrAdminApiKeyActor } = await import('@/lib/org-admin');
    const roles: Record<string, { orgId: string; role: string } | null> = {
      'owner-u:org-1': { orgId: 'org-1', role: 'owner' },
      'admin-u:org-1': { orgId: 'org-1', role: 'admin' },
      'member-u:org-1': { orgId: 'org-1', role: 'member' },
    };
    const resolveMembership = async (userId: string, orgId?: string | null) =>
      roles[`${userId}:${orgId ?? ''}`] ?? null;

    const ownerWrite = await requireCurrentOrgAdminOrAdminApiKeyActor(
      {
        apiKey: { id: 'k1', scope: 'write', source: 'ba-key', createdByUserId: 'owner-u' },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      },
      { resolveMembership },
    );
    expect(ownerWrite).toMatchObject({
      baUserId: 'owner-u',
      orgId: 'org-1',
      role: 'owner',
      source: 'ba-key',
    });

    const adminSend = await requireCurrentOrgAdminOrAdminApiKeyActor(
      {
        apiKey: { id: 'k2', scope: 'send', source: 'ba-key', createdByUserId: 'admin-u' },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      },
      { resolveMembership },
    );
    expect(adminSend).toMatchObject({
      baUserId: 'admin-u',
      orgId: 'org-1',
      role: 'admin',
      source: 'ba-key',
    });

    // Read-only / agent_runtime / site-scoped / unattributed / member / removed creator all fail closed.
    const deniedCases = [
      {
        apiKey: { id: 'k3', scope: 'read', source: 'ba-key', createdByUserId: 'owner-u' },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      },
      {
        apiKey: { id: 'k4', scope: 'agent_runtime', source: 'ba-key', createdByUserId: 'owner-u' },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      },
      {
        apiKey: { id: 'k5', scope: 'write', source: 'ba-key', createdByUserId: 'owner-u' },
        org: { orgId: 'org-1', siteConstraint: 12, siteConstraints: [12], source: 'ba-key' },
      },
      {
        apiKey: { id: 'k6', scope: 'write', source: 'ba-key', createdByUserId: 'owner-u' },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: [12, 13], source: 'ba-key' },
      },
      {
        apiKey: { id: 'k7', scope: 'write', source: 'ba-key', createdByUserId: null },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      },
      {
        apiKey: { id: 'k8', scope: 'write', source: 'ba-key', createdByUserId: 'member-u' },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      },
      {
        apiKey: { id: 'k9', scope: 'write', source: 'ba-key', createdByUserId: 'removed-u' },
        org: { orgId: 'org-1', siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      },
    ];
    for (const reqCase of deniedCases) {
      expect(
        await requireCurrentOrgAdminOrAdminApiKeyActor(reqCase, { resolveMembership }),
      ).toBeNull();
    }
  });

  it('blocks native Better Auth organization update/delete paths and pins metadata immutability', () => {
    const authRouteSrc = readFileSync(join(API_ROUTES_DIR, 'auth', '$.ts'), 'utf8');
    expect(authRouteSrc).toContain('/^\\/api\\/auth\\/organization\\/(update|delete)(\\/|$)/i');

    const authLibSrc = readFileSync(join(SERVER_SRC_DIR, 'lib', 'auth.ts'), 'utf8');
    expect(authLibSrc).toContain('disableOrganizationDeletion: true');
    expect(authLibSrc).toContain('ORGANIZATION_METADATA_IMMUTABLE');
  });

  it('pins legacy Resend compatibility webhook delivery to independently verified URL siteId', async () => {
    let ingestedCalls = 0;
    let ingestedRoute: any = null;
    const makeFakeReq = (toAddress: string) => {
      const payload = Buffer.from(JSON.stringify({ to: [toAddress] }), 'utf8');
      return {
        method: 'POST',
        query: { siteId: '1' },
        headers: {
          'svix-id': 'msg_1',
          'svix-timestamp': '1700000000',
          'svix-signature': 'v1,sig',
        },
        async *[Symbol.asyncIterator]() {
          yield payload;
        },
      } as any;
    };
    const fakeProvider = {
      provider: 'resend' as const,
      async parseInboundWebhook(raw: Buffer) {
        const parsed = JSON.parse(raw.toString('utf8'));
        return {
          threadKey: 'msg-1@example.com',
          from: 'customer@external.test',
          to: parsed.to,
          cc: [],
          subject: 'Confidential',
          text: 'Secret body',
          html: null,
          attachments: [],
          headers: {},
          receivedAt: new Date('2027-01-01T00:00:00Z'),
        };
      },
    } as any;

    // Shared Resend account: Site A webhook receives email addressed to Site B -> rejected without ingest.
    const mismatchHandler = createResendCompatWebhookHandler({
      resolveIntegration: async () => fakeProvider,
      resolveRecipientSiteId: async () => ({ siteId: 2 }),
      ingestInbound: async (_parsed, route) => {
        ingestedCalls += 1;
        ingestedRoute = route;
        return { skipped: false } as any;
      },
    });
    const mismatchRes = mockRes();
    await mismatchHandler(makeFakeReq('support@site-b.test'), mismatchRes.res);
    expect(mismatchRes.out.statusCode).toBe(200);
    expect(mismatchRes.out.body?.result).toEqual({
      skipped: true,
      reason: 'recipient_site_mismatch',
    });
    expect(ingestedCalls).toBe(0);

    // Unknown recipient domain -> rejected without ingest.
    const unknownHandler = createResendCompatWebhookHandler({
      resolveIntegration: async () => fakeProvider,
      resolveRecipientSiteId: async () => ({ skipped: true, reason: 'unknown_domain' }),
      ingestInbound: async () => {
        ingestedCalls += 1;
        return { skipped: false } as any;
      },
    });
    const unknownRes = mockRes();
    await unknownHandler(makeFakeReq('support@unknown.test'), unknownRes.res);
    expect(unknownRes.out.statusCode).toBe(200);
    expect(unknownRes.out.body?.result).toEqual({ skipped: true, reason: 'unknown_domain' });
    expect(ingestedCalls).toBe(0);

    // Matching recipient belonging to Site A -> ingested with pinned route.
    const matchHandler = createResendCompatWebhookHandler({
      resolveIntegration: async () => fakeProvider,
      resolveRecipientSiteId: async () => ({ siteId: 1 }),
      ingestInbound: async (_parsed, route) => {
        ingestedCalls += 1;
        ingestedRoute = route;
        return { skipped: false } as any;
      },
    });
    const matchRes = mockRes();
    await matchHandler(makeFakeReq('support@site-a.test'), matchRes.res);
    expect(matchRes.out.statusCode).toBe(200);
    expect(ingestedCalls).toBe(1);
    expect(ingestedRoute).toEqual({ siteId: 1, expectedAddress: 'support@site-a.test' });
  });
});

describe('Layer 1: Runtime security regression checks', () => {
  it('blocks cross-origin mutating requests in withBaSession before session resolution', async () => {
    let called = false;
    const wrapped = withBaSession(async (_req, res) => {
      called = true;
      return res.status(200).json({ ok: true });
    });

    const { out, res } = mockRes();
    await wrapped(
      {
        method: 'POST',
        headers: {
          host: 'arcops.cc',
          origin: 'https://evil.example',
        },
      },
      res,
    );

    expect(called).toBe(false);
    expect(out.statusCode).toBe(403);
    expect(out.body?.error?.code).toBe('cross_origin_blocked');
  });

  it('rejects dot-segment and backslash protocol-relative open redirects', () => {
    const payloads = [
      '//evil.example/phish',
      '/.//evil.example/phish',
      '/a/..//evil.example/phish',
      '/\\evil.example',
      'https://evil.example/phish',
    ];
    for (const payload of payloads) {
      expect(emailReturnToSchema.safeParse(payload).success).toBe(false);
      expect(normalizeEmailReturnTo(payload)).toBe('/settings/integrations');
      expect(normalizeAuthReturnTo(payload)).toBeUndefined();
    }

    expect(normalizeEmailReturnTo('/w/acme/inbox?tab=email')).toBe('/w/acme/inbox?tab=email');
    expect(normalizeAuthReturnTo('/w/acme/overview?site=1')).toBe('/w/acme/overview?site=1');
  });

  it('hardens EmailHtmlFrame against foreign-content <style> XSS breakout with nonce CSP', () => {
    const srcdoc = buildEmailFrameSrcdoc({
      sanitized: '<p>Hello</p>',
      headStyles: 'body { color: red; } </style><script>alert(1)</script><style>',
      bodyClass: 'valid-class " onload="alert(1)',
      bodyStyle: 'color: black; background: url(javascript:alert(1)); "><script>alert(1)</script>',
      appOrigin: 'https://ops.example.com',
      allowRemoteImages: false,
    });

    expect(srcdoc).not.toContain('alert(1)');
    expect(srcdoc).not.toContain("script-src 'unsafe-inline'");
    expect(srcdoc).toMatch(/script-src 'nonce-[a-f0-9]{32}'/);
    expect(srcdoc).toMatch(/<script nonce="[a-f0-9]{32}">/);
    expect(srcdoc).not.toContain('</style><script>');
  });

  it('validates inspectProductWebsite domains strictly as bare hostnames without ports or paths', () => {
    expect(normalizeInspectDomain('example.com')).toBe('example.com');
    expect(normalizeInspectDomain('https://sub.example.com/')).toBe('sub.example.com');

    for (const bad of [
      '127.0.0.1',
      '169.254.169.254',
      'localhost',
      'example.com:8080',
      'example.com/internal/admin',
      'example.com?foo=bar',
      'user:pass@example.com',
      'arcops.cc/healthz/operations',
    ]) {
      expect(normalizeInspectDomain(bad)).toBeNull();
    }
  });

  it('rejects non-admin members across Telegram, Discord, and Facts policy mutations', async () => {
    const denyAdmin = async () => null;
    const okSite = async () => 'org-1';
    const fakeDb: any = {
      select() {
        const ch: any = {
          from() {
            return ch;
          },
          where() {
            return ch;
          },
          orderBy() {
            return ch;
          },
          limit() {
            return ch;
          },
          then(resolve: any) {
            return Promise.resolve([{ id: 1, orgId: 'org-1', siteId: 1 }]).then(resolve);
          },
        };
        return ch;
      },
    };

    const cases: Array<{ name: string; run: () => Promise<{ statusCode: number }> }> = [
      {
        name: 'POST telegram/bots',
        run: async () => {
          const { out, res } = mockRes();
          await createTelegramBotsHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })({ method: 'POST', query: { id: '1' }, body: { bot_token: 'x' } }, res);
          return out;
        },
      },
      {
        name: 'POST telegram/bots/$botId/activate',
        run: async () => {
          const { out, res } = mockRes();
          await createTelegramBotActivateHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })({ method: 'POST', query: { id: '1', botId: '1' }, body: { active: true } }, res);
          return out;
        },
      },
      {
        name: 'POST discord/bots',
        run: async () => {
          const { out, res } = mockRes();
          await createDiscordBotsHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })({ method: 'POST', query: { id: '1' }, body: { bot_token: 'x' } }, res);
          return out;
        },
      },
      {
        name: 'PATCH discord/bots/$botId',
        run: async () => {
          const { out, res } = mockRes();
          await createDiscordBotItemHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })({ method: 'PATCH', query: { id: '1', botId: '1' }, body: {} }, res);
          return out;
        },
      },
      {
        name: 'POST discord/bots/$botId/activate',
        run: async () => {
          const { out, res } = mockRes();
          await createDiscordBotActivateHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })({ method: 'POST', query: { id: '1', botId: '1' }, body: { active: true } }, res);
          return out;
        },
      },
      {
        name: 'POST discord/bots/$botId/ticket-panel',
        run: async () => {
          const { out, res } = mockRes();
          await createDiscordBotTicketPanelHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })({ method: 'POST', query: { id: '1', botId: '1' }, body: {} }, res);
          return out;
        },
      },
      {
        name: 'PUT facts/policies/$slug (browser member)',
        run: async () => {
          const { out, res } = mockRes();
          await createPutPolicyHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })(
            {
              method: 'PUT',
              query: { id: '1', slug: 'refunds' },
              body: {
                title: 'Refund policy',
                body_md: 'No refunds.',
                stale_after: '2028-01-01T00:00:00Z',
              },
            },
            res,
          );
          return out;
        },
      },
      {
        name: 'POST facts/push (browser member)',
        run: async () => {
          const { out, res } = mockRes();
          await createPushFactsHandler({
            db: fakeDb,
            verifySiteAccess: okSite,
            requireAdmin: denyAdmin,
          })(
            {
              method: 'POST',
              query: { id: '1' },
              body: {
                facts: [{ slug: 'pricing', title: 'Pricing', body_md: 'Free' }],
              },
            },
            res,
          );
          return out;
        },
      },
    ];

    for (const testCase of cases) {
      const out = await testCase.run();
      expect(out.statusCode, testCase.name).toBe(403);
    }
  });
});
