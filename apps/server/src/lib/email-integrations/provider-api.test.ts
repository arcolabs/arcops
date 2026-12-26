import { afterEach, describe, expect, it } from 'bun:test';

import {
  assertCloudflareZoneSelection,
  cloudflareRoutingReady,
  deployCloudflareInboxWorker,
  ensureResendWebhook,
  findResendDomain,
  findResendWebhook,
  getResendWebhook,
  getCloudflareWorkerState,
  hasMxOutsideTargets,
  hasNonCloudflareMx,
  enableCloudflareEmailRouting,
  enableCloudflareSubaddressing,
  getCloudflareRoutingDns,
  getCloudflareRoutingSettings,
  getCloudflareSendingDns,
  listCloudflareAccounts,
  listPublicMxRecords,
  listCloudflareZones,
  providerDnsRecords,
  restoreCloudflareRoutingRule,
  resendCapabilityReady,
  resendCapabilityRecords,
  setCloudflareInboxWorkerSecret,
  updateCloudflareRoutingRule,
} from './provider-api';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Email provider API safety contracts', () => {
  it('blocks automatic Cloudflare receive provisioning when any non-Cloudflare MX exists', () => {
    expect(
      hasNonCloudflareMx(
        [{ content: 'route1.mx.cloudflare.net' }, { content: 'route2.mx.cloudflare.net.' }],
        [
          { type: 'MX', name: 'example.com', value: 'route1.mx.cloudflare.net' },
          { type: 'MX', name: 'example.com', value: 'route2.mx.cloudflare.net' },
        ],
      ),
    ).toBe(false);
    expect(
      hasNonCloudflareMx(
        [{ content: 'route1.mx.cloudflare.net' }, { content: 'aspmx.l.google.com' }],
        [{ type: 'MX', name: 'example.com', value: 'route1.mx.cloudflare.net' }],
      ),
    ).toBe(true);
    expect(
      hasNonCloudflareMx(
        [{ content: 'unrecognized.mx.cloudflare.net' }],
        [{ type: 'MX', name: 'example.com', value: 'route1.mx.cloudflare.net' }],
      ),
    ).toBe(true);
  });

  it('blocks Resend receive provisioning when public MX points outside the required targets', () => {
    expect(
      hasMxOutsideTargets(
        [{ priority: 10, target: 'inbound-smtp.resend.example.' }],
        ['inbound-smtp.resend.example'],
      ),
    ).toBe(false);
    expect(
      hasMxOutsideTargets(
        [{ priority: 1, target: 'aspmx.l.google.com' }],
        ['inbound-smtp.resend.example'],
      ),
    ).toBe(true);
  });

  it('evaluates Resend readiness per capability when the aggregate domain is partial', () => {
    const domain = {
      id: 'domain-1',
      name: 'example.com',
      status: 'partially_verified',
      capabilities: { sending: 'enabled', receiving: 'enabled' },
      records: [
        { record: 'SPF', type: 'TXT', name: 'send', value: 'spf', status: 'verified' },
        {
          record: 'DKIM',
          type: 'TXT',
          name: 'resend._domainkey',
          value: 'dkim',
          status: 'verified',
        },
        {
          record: 'Receiving MX',
          type: 'MX',
          name: 'example.com',
          value: 'inbound',
          status: 'pending',
        },
      ],
    };
    expect(resendCapabilityRecords(domain, 'send')).toHaveLength(2);
    expect(resendCapabilityReady(domain, 'send')).toBe(true);
    expect(resendCapabilityReady(domain, 'receive')).toBe(false);
  });

  it('requires the selected zone to belong to the grant and contain the email domain', () => {
    expect(() =>
      assertCloudflareZoneSelection({
        zone: { id: 'zone-1', name: 'example.com', account: { id: 'account-1' } },
        accountId: 'account-1',
        domain: 'mail.example.com',
      }),
    ).not.toThrow();
    expect(() =>
      assertCloudflareZoneSelection({
        zone: { id: 'zone-1', name: 'example.com', account: { id: 'other' } },
        accountId: 'account-1',
        domain: 'example.com',
      }),
    ).toThrow('selected zone does not belong');
    expect(() =>
      assertCloudflareZoneSelection({
        zone: { id: 'zone-1', name: 'example.com', account: { id: 'account-1' } },
        accountId: 'account-1',
        domain: 'example.net',
      }),
    ).toThrow('selected Cloudflare zone does not contain');
  });

  it('lists only active zones within the selected account grant', async () => {
    let capturedUrl = '';
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer oauth-token');
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: [{ id: 'zone-1', name: 'example.com', account: { id: 'account-1' } }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const zones = await listCloudflareZones({ accessToken: 'oauth-token', accountId: 'account-1' });
    const url = new URL(capturedUrl);
    expect(url.pathname).toBe('/client/v4/zones');
    expect(url.searchParams.get('account.id')).toBe('account-1');
    expect(url.searchParams.get('status')).toBe('active');
    expect(zones[0].name).toBe('example.com');
  });

  it('discovers OAuth accounts through accepted Cloudflare memberships', async () => {
    let capturedUrl = '';
    globalThis.fetch = (async (url: string | URL | Request) => {
      capturedUrl = String(url);
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: [
            {
              id: 'membership-1',
              status: 'accepted',
              account: { id: 'account-1', name: 'Primary' },
            },
            {
              id: 'membership-2',
              status: 'pending',
              account: { id: 'account-2', name: 'Pending' },
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const { accounts } = await listCloudflareAccounts('oauth-token');
    expect(new URL(capturedUrl).pathname).toBe('/client/v4/memberships');
    expect(accounts).toEqual([{ id: 'account-1', name: 'Primary' }]);
  });

  it('follows Cloudflare result metadata instead of silently truncating zones', async () => {
    const pages: number[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      const page = Number(new URL(String(url)).searchParams.get('page'));
      pages.push(page);
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: [
            {
              id: `zone-${page}`,
              name: page === 1 ? 'first.example' : 'second.example',
              account: { id: 'account-1' },
            },
          ],
          result_info: { page, per_page: 50, total_pages: 2 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const zones = await listCloudflareZones({ accessToken: 'oauth-token', accountId: 'account-1' });
    expect(pages).toEqual([1, 2]);
    expect(zones.map((zone) => zone.name)).toEqual(['first.example', 'second.example']);
  });

  it('scopes Cloudflare routing DNS reads and enable writes to the channel domain', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result:
            init?.method === 'POST'
              ? { id: 'routing-1', enabled: true, name: 'inbound.example.com', status: 'ready' }
              : { record: [], errors: [] },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await getCloudflareRoutingDns({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
      zoneName: 'example.com',
      domain: 'inbound.example.com',
    });
    await enableCloudflareEmailRouting({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
      zoneName: 'example.com',
      domain: 'inbound.example.com',
    });
    expect(new URL(calls[0].url).searchParams.get('subdomain')).toBe('inbound.example.com');
    expect(JSON.parse(calls[1].body)).toEqual({ name: 'inbound.example.com' });
  });

  it('uses Email Routing settings, not the required DNS list, as the readiness signal', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            id: 'routing-1',
            enabled: false,
            name: 'example.com',
            status: 'unconfigured',
            support_subaddress: false,
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const settings = await getCloudflareRoutingSettings({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
    });
    expect(cloudflareRoutingReady(settings)).toBe(false);
    expect(cloudflareRoutingReady({ ...settings, enabled: true, status: 'ready' })).toBe(true);
  });

  it('enables Cloudflare plus addressing with the minimal settings patch', async () => {
    const calls: Array<{ url: string; method: string; body: BodyInit | null | undefined }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body });
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            id: 'routing-1',
            enabled: true,
            name: 'example.com',
            status: 'ready',
            support_subaddress: true,
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const settings = await enableCloudflareSubaddressing({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
    });
    expect(settings.support_subaddress).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://api.cloudflare.com/client/v4/zones/zone-1/email/routing',
      method: 'PATCH',
    });
    expect(JSON.parse(String(calls[0].body))).toEqual({ support_subaddress: true });
  });

  it('omits the Cloudflare subdomain parameter and accepts the apex DNS response shape', async () => {
    const calls: Array<{ url: string; body: BodyInit | null | undefined }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body });
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result:
            init?.method === 'POST'
              ? { id: 'routing-1', enabled: true, name: 'example.com', status: 'ready' }
              : [
                  {
                    type: 'MX',
                    name: 'example.com',
                    content: 'route1.mx.cloudflare.net.',
                    priority: 10,
                  },
                ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const dns = await getCloudflareRoutingDns({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
      zoneName: 'example.com',
      domain: 'example.com',
    });
    await enableCloudflareEmailRouting({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
      zoneName: 'example.com',
      domain: 'example.com',
    });
    expect(new URL(calls[0].url).searchParams.has('subdomain')).toBe(false);
    expect(dns).toEqual({
      records: [
        { type: 'MX', name: 'example.com', value: 'route1.mx.cloudflare.net.', priority: 10 },
      ],
      missing: [],
    });
    expect(calls[1].body).toBeUndefined();
  });

  it('fails closed on malformed Cloudflare DNS records', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: [{ type: 'TXT', name: '_domainkey.example.com', content: { unsafe: true } }],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      getCloudflareSendingDns({
        accessToken: 'oauth-token',
        zoneId: 'zone-1',
        subdomainId: 'subdomain-1',
      }),
    ).rejects.toMatchObject({ code: 'cloudflare_resources_invalid' });
  });

  it('fails closed on malformed public MX answers', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          Status: 0,
          Answer: { type: 15, data: '10 inbound.example.com' },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(listPublicMxRecords('example.com')).rejects.toMatchObject({
      code: 'dns_lookup_failed',
    });
  });

  it('normalizes provider DNS records without leaking provider-specific fields', () => {
    expect(
      providerDnsRecords([
        {
          record: 'MX',
          name: 'mail.example.com',
          value: 'mx.example.net',
          priority: 10,
          status: 'pending',
        },
        { type: 'TXT', name: '_dmarc.example.com', content: 'v=DMARC1' },
        { type: 'TXT', name: null, content: 'ignored' },
      ]),
    ).toEqual([
      { type: 'MX', name: 'mail.example.com', value: 'mx.example.net', priority: 10 },
      { type: 'TXT', name: '_dmarc.example.com', value: 'v=DMARC1' },
    ]);
  });

  it('repairs a disabled or incomplete Resend webhook without rotating its secret', async () => {
    let captured: { url: string; body: unknown } | null = null;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), body: JSON.parse(String(init?.body)) };
      return new Response(JSON.stringify({ id: 'webhook-1' }), { status: 200 });
    }) as unknown as typeof fetch;
    const webhook = await ensureResendWebhook({
      accessToken: 'oauth-token',
      endpoint: 'https://arcops.cc/api/email/webhooks/resend/epc_1',
      existingWebhook: { id: 'webhook-1', status: 'disabled', events: ['email.received'] },
      existingSigningSecret: 'secret-1',
    });
    const updateCall = captured as { url: string; body: unknown } | null;
    expect(updateCall?.url.endsWith('/webhooks/webhook-1')).toBe(true);
    expect(updateCall?.body).toEqual(
      expect.objectContaining({
        status: 'enabled',
        events: expect.arrayContaining([
          'email.received',
          'email.delivered',
          'email.bounced',
          'email.suppressed',
        ]),
      }),
    );
    expect(webhook).toEqual({ id: 'webhook-1', signingSecret: 'secret-1' });
  });

  it('recovers an existing Resend webhook signing secret without exposing provider extras', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'webhook-1',
          endpoint: 'https://arcops.cc/api/email/webhooks/resend/epc_1',
          status: 'enabled',
          events: ['email.received', 'email.delivered'],
          signing_secret: 'whsec_recovered',
          unsafe_extra: 'ignored',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(getResendWebhook('oauth-token', 'webhook-1')).resolves.toEqual({
      id: 'webhook-1',
      endpoint: 'https://arcops.cc/api/email/webhooks/resend/epc_1',
      status: 'enabled',
      events: ['email.received', 'email.delivered'],
      signingSecret: 'whsec_recovered',
    });
  });

  it('adopts an existing exact-endpoint Resend webhook instead of creating a duplicate', async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/webhooks/webhook-1')) {
        return new Response(
          JSON.stringify({
            id: 'webhook-1',
            endpoint: 'https://arcops.cc/api/email/webhooks/resend/epc_1',
            status: 'enabled',
            events: [
              'email.received',
              'email.delivered',
              'email.bounced',
              'email.failed',
              'email.complained',
              'email.suppressed',
            ],
            signing_secret: 'whsec_recovered',
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'webhook-1',
              endpoint: 'https://arcops.cc/api/email/webhooks/resend/epc_1',
              status: 'enabled',
            },
          ],
          has_more: false,
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await expect(
      ensureResendWebhook({
        accessToken: 'oauth-token',
        endpoint: 'https://arcops.cc/api/email/webhooks/resend/epc_1',
      }),
    ).resolves.toEqual({ id: 'webhook-1', signingSecret: 'whsec_recovered' });
    expect(methods).toEqual(['GET', 'GET']);
  });

  it('finds Resend domains beyond the first page before attempting creation', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      const value = String(url);
      calls.push(value);
      if (value.endsWith('/domains/domain-2')) {
        return new Response(
          JSON.stringify({
            id: 'domain-2',
            name: 'target.example',
            status: 'verified',
            capabilities: { sending: 'enabled' },
          }),
          { status: 200 },
        );
      }
      const after = new URL(value).searchParams.get('after');
      return new Response(
        JSON.stringify(
          after
            ? {
                data: [{ id: 'domain-2', name: 'target.example', status: 'verified' }],
                has_more: false,
              }
            : {
                data: [{ id: 'domain-1', name: 'other.example', status: 'verified' }],
                has_more: true,
              },
        ),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    expect((await findResendDomain('oauth-token', 'target.example'))?.id).toBe('domain-2');
    expect(new URL(calls[1]).searchParams.get('after')).toBe('domain-1');
  });

  it('fails closed when Resend claims another page without a cursor', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [],
          has_more: true,
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(findResendWebhook('oauth-token', 'https://arcops.cc/hook')).rejects.toMatchObject({
      code: 'resend_pagination_invalid',
    });
  });

  it('detects a tampered Cloudflare Worker even when its webhook binding still matches', async () => {
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/settings')) {
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            result: {
              bindings: [
                { type: 'plain_text', name: 'ARCOPS_INBOX_URL', text: 'https://arcops.cc/hook' },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('export default { async email() { /* tampered */ } }', { status: 200 });
    }) as unknown as typeof fetch;
    expect(
      await getCloudflareWorkerState({
        accessToken: 'oauth-token',
        accountId: 'account-1',
        workerName: 'arcops-inbox-1',
        webhookUrl: 'https://arcops.cc/hook',
      }),
    ).toEqual({ exists: true, webhookUrlMatches: true, sourceMatches: false });
  });

  it('reads the exact entry module from Cloudflare multipart Worker content', async () => {
    const workerSource = `export default {
  async email(message, env) {
    const rawAuth = message.headers?.get("authentication-results");
    const edgeAuth = rawAuth ? rawAuth.split(/,\\s*(?=[a-z0-9._-]+\\s*;)/i)[0].trim().slice(0, 2048) : "";
    const headers = {
      "Authorization": "Bearer " + env.ARCOPS_INBOX_SECRET,
      "x-envelope-to": message.to
    };
    if (edgeAuth) headers["x-arcops-auth-results"] = edgeAuth;
    const response = await fetch(env.ARCOPS_INBOX_URL, {
      method: "POST",
      headers,
      body: message.raw
    });
    if (!response.ok) throw new Error("arcops_ingest_" + response.status);
  }
};`;
    expect(workerSource).toContain('authentication-results');
    expect(workerSource).toContain('x-arcops-auth-results');
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/settings')) {
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            result: {
              bindings: [
                { type: 'plain_text', name: 'ARCOPS_INBOX_URL', text: 'https://arcops.cc/hook' },
              ],
            },
          }),
          { status: 200 },
        );
      }
      const form = new FormData();
      form.append('metadata', JSON.stringify({ main_module: 'worker.mjs' }));
      form.append(
        'worker.mjs',
        new Blob([workerSource], { type: 'application/javascript+module' }),
        'worker.mjs',
      );
      return new Response(form, { status: 200 });
    }) as unknown as typeof fetch;
    expect(
      await getCloudflareWorkerState({
        accessToken: 'oauth-token',
        accountId: 'account-1',
        workerName: 'arcops-inbox-1',
        webhookUrl: 'https://arcops.cc/hook',
      }),
    ).toEqual({ exists: true, webhookUrlMatches: true, sourceMatches: true });
  });

  it('keeps Cloudflare Worker source and secret writes independently reviewable', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body });
      return new Response(JSON.stringify({ success: true, errors: [], result: {} }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    await deployCloudflareInboxWorker({
      accessToken: 'oauth-token',
      accountId: 'account-1',
      workerName: 'arcops-inbox-1',
      webhookUrl: 'https://arcops.cc/hook',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.endsWith('/workers/scripts/arcops-inbox-1')).toBe(true);
    expect(calls[0].body).toBeInstanceOf(FormData);

    await setCloudflareInboxWorkerSecret({
      accessToken: 'oauth-token',
      accountId: 'account-1',
      workerName: 'arcops-inbox-1',
      webhookSecret: 'secret-1',
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].url.endsWith('/workers/scripts/arcops-inbox-1/secrets')).toBe(true);
    expect(JSON.parse(String(calls[1].body))).toEqual({
      name: 'ARCOPS_INBOX_SECRET',
      text: 'secret-1',
      type: 'secret_text',
    });
  });

  it('updates an existing Cloudflare address rule in place', async () => {
    let body: any;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ success: true, errors: [], result: { id: 'rule-1', ...body } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const rule = await updateCloudflareRoutingRule({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
      ruleId: 'rule-1',
      address: 'support@example.com',
      workerName: 'arcops-inbox-1',
    });
    expect(body).toEqual(
      expect.objectContaining({
        enabled: true,
        actions: [{ type: 'worker', value: ['arcops-inbox-1'] }],
      }),
    );
    expect(rule.id).toBe('rule-1');
  });

  it('restores the complete reviewed Cloudflare address rule', async () => {
    let body: any;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ success: true, errors: [], result: { id: 'rule-1', ...body } }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await restoreCloudflareRoutingRule({
      accessToken: 'oauth-token',
      zoneId: 'zone-1',
      ruleId: 'rule-1',
      name: 'Original support route',
      enabled: false,
      matcher: { type: 'literal', field: 'to', value: 'support@example.com' },
      action: { type: 'forward', value: 'owner@example.net' },
    });
    expect(body).toEqual({
      name: 'Original support route',
      enabled: false,
      matchers: [{ type: 'literal', field: 'to', value: 'support@example.com' }],
      actions: [{ type: 'forward', value: ['owner@example.net'] }],
    });
  });
});
