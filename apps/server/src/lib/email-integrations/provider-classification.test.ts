import { afterEach, describe, expect, it } from 'bun:test';

import {
  classifyCloudflareProviderError,
  createCloudflareRoutingRule,
  disableCloudflareRoutingRule,
  enableCloudflareEmailRouting,
} from './provider-api';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Cloudflare provider error classification', () => {
  it('maps a revoked token to an actionable reconnect error, never Workers Paid', () => {
    const error = classifyCloudflareProviderError({
      status: 401,
      message: 'Authentication error',
      context: 'send',
    });
    expect(error.code).toBe('provider_auth_rejected');
    expect(error.httpStatus).toBe(502);
    expect(error.message).toMatch(/reconnect/i);
  });

  it('classifies a confirmed Workers Paid denial as 422 on the sending path only', () => {
    const error = classifyCloudflareProviderError({
      status: 403,
      message: 'Email sending requires Workers Paid',
      context: 'send',
    });
    expect(error.code).toBe('cloudflare_email_sending_requires_workers_paid');
    expect(error.httpStatus).toBe(422);
    expect(error.message).toMatch(/Workers Paid/i);

    // The same 403 body on the receiving path is a permission error, not a
    // plan notice - Receiving never requires Workers Paid.
    const receive = classifyCloudflareProviderError({
      status: 403,
      message: 'Email sending requires Workers Paid',
      context: 'receive',
    });
    expect(receive.code).toBe('cloudflare_permission_denied');
  });

  it('does not map every 403 to Workers Paid', () => {
    const generic = classifyCloudflareProviderError({
      status: 403,
      message: 'Member access denied',
      context: 'send',
    });
    expect(generic.code).toBe('cloudflare_permission_denied');
    expect(generic.httpStatus).toBe(403);
    expect(generic.message).toMatch(/permission/i);
  });

  it('separates 409 conflicts, 429 rate limits, and 5xx transient errors', () => {
    const conflict = classifyCloudflareProviderError({
      status: 409,
      message: 'Rule conflict',
      context: 'receive',
    });
    expect(conflict.code).toBe('cloudflare_conflict');
    expect(conflict.httpStatus).toBe(409);

    const limited = classifyCloudflareProviderError({
      status: 429,
      message: 'Too many requests',
      context: 'receive',
    });
    expect(limited.code).toBe('cloudflare_rate_limited');
    expect(limited.httpStatus).toBe(429);

    const transient = classifyCloudflareProviderError({
      status: 503,
      message: 'Service unavailable',
      context: 'receive',
    });
    expect(transient.code).toBe('cloudflare_transient_error');
    expect(transient.httpStatus).toBe(502);
  });
});

describe('Cloudflare receiving rule writes', () => {
  it('creates a literal per-address rule and never touches catch-all', async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            id: 'rule-1',
            name: 'Arcops inbox · legal@example.com',
            enabled: true,
            matchers: [{ type: 'literal', field: 'to', value: 'legal@example.com' }],
            actions: [{ type: 'worker', value: ['arcops-inbox-x'] }],
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await createCloudflareRoutingRule({
      accessToken: 'token',
      zoneId: 'zone-1',
      address: 'legal@example.com',
      workerName: 'arcops-inbox-x',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain('/email/routing/rules');
    expect(requests[0].url).not.toContain('catch_all');
    expect(requests[0].body).toMatchObject({
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: 'legal@example.com' }],
      actions: [{ type: 'worker', value: ['arcops-inbox-x'] }],
    });
  });

  it('disables only the target rule, preserving matchers and actions', async () => {
    const requests: Array<{ url: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            id: 'rule-1',
            name: 'Arcops inbox · support@example.com',
            enabled: false,
            matchers: [{ type: 'literal', field: 'to', value: 'support@example.com' }],
            actions: [{ type: 'worker', value: ['arcops-inbox-x'] }],
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await disableCloudflareRoutingRule({
      accessToken: 'token',
      zoneId: 'zone-1',
      rule: {
        id: 'rule-1',
        name: 'Arcops inbox · support@example.com',
        enabled: true,
        matchers: [{ type: 'literal', field: 'to', value: 'support@example.com' }],
        actions: [{ type: 'worker', value: ['arcops-inbox-x'] }],
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain('/email/routing/rules/rule-1');
    expect(requests[0].url).not.toContain('catch_all');
    expect(requests[0].body).toMatchObject({
      enabled: false,
      matchers: [{ type: 'literal', field: 'to', value: 'support@example.com' }],
      actions: [{ type: 'worker', value: ['arcops-inbox-x'] }],
    });
  });

  it('enables a receiving subdomain with an explicit name payload', async () => {
    const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: {
            id: 'routing-1',
            enabled: true,
            name: 'email routing',
            status: 'ready',
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await enableCloudflareEmailRouting({
      accessToken: 'token',
      zoneId: 'zone-1',
      zoneName: 'example.com',
      domain: 'mail.example.com',
    });
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toContain('/email/routing/dns');
    expect(requests[0].url).not.toContain('catch_all');
    expect(requests[0].body).toEqual({ name: 'mail.example.com' });
  });
});
