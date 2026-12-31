import { describe, expect, test } from 'bun:test';

import { apiPathGuardResponse, KNOWN_API_NAMESPACES } from './api-path-guard';

describe('apiPathGuardResponse', () => {
  test('allows canonical /api paths and preserves valid dynamic parameter encodings', () => {
    const allowed = [
      'https://arcops.cc/api/sites',
      'https://arcops.cc/api/sites/',
      'https://arcops.cc/api/sites/1',
      'https://arcops.cc/api/sites/1/customers',
      'https://arcops.cc/api/analytics/1/overview',
      'https://arcops.cc/api/integrations?site_id=1',
      'https://arcops.cc/api/sites/1/facts/policies/Refund%20Policy',
      'https://arcops.cc/api/sites/1/facts/policies/user%40example.com',
      'https://arcops.cc/api/sites/1/facts/policies/Refund-Policy_V2',
      'https://arcops.cc/api/sites/1/customers?page=%2Fpricing&email=a%2Bb%40example.com',
      'https://arcops.cc/api/auth/sign-in/email',
      'https://arcops.cc/api/webhook-endpoints',
      'https://arcops.cc/api/attention-records',
      'https://arcops.cc/api/managed-tools',
      'https://arcops.cc/api/overview',
      'https://arcops.cc/api/collect',
      'https://arcops.cc/api/mcp',
    ];

    for (const url of allowed) {
      expect(apiPathGuardResponse(new Request(url))).toBeNull();
    }
  });

  test('ignores non-API paths', () => {
    const nonApi = [
      'https://arcops.cc/',
      'https://arcops.cc/login',
      'https://arcops.cc/Login',
      'https://arcops.cc/s/share-token-123',
      'https://arcops.cc/docs/api-keys',
      'https://arcops.cc/api-docs',
      'https://arcops.cc/apiv2/sites/1',
      'https://arcops.cc/healthz',
    ];

    for (const url of nonApi) {
      expect(apiPathGuardResponse(new Request(url))).toBeNull();
    }
  });

  test('rejects malformed percent-encoding, %00, %2f/%5c, //, and .. segments with 400 bad_request', async () => {
    const malformedUrls = [
      'https://arcops.cc/api/sites/%zz',
      'https://arcops.cc/api/sites/%E0%A4%A',
      'https://arcops.cc/api/sites/1%2',
      'https://arcops.cc/api/sites/1%00',
      'https://arcops.cc/api%00/sites/1',
      'https://arcops.cc/api/sites/1%2fcustomers',
      'https://arcops.cc/api/sites/1%2Fcustomers',
      'https://arcops.cc/api/sites/1%5ccustomers',
      'https://arcops.cc/api/sites/1%5Ccustomers',
      'https://arcops.cc/api%2fsites/1',
      'https://arcops.cc/api%5csites/1',
      'https://arcops.cc/%2fapi/sites/1',
      'https://arcops.cc/api//sites/1',
      'https://arcops.cc//api/sites/1',
      'https://arcops.cc/api/sites//1',
    ];

    for (const url of malformedUrls) {
      const res = apiPathGuardResponse(new Request(url));
      expect(res, `expected 400 for ${url}`).not.toBeNull();
      expect(res!.status).toBe(400);
      const body = await res!.json();
      expect(body.error.code).toBe('bad_request');
    }

    // Raw unnormalized `..` and `%2e%2e` segments (WHATWG Request/URL collapses
    // dot-segments before exposing request.url, so test raw proxy/server inputs directly)
    for (const rawUrl of [
      'https://arcops.cc/api/sites/1/../2/customers',
      'https://arcops.cc/api/sites/%2e%2e/2',
      'https://arcops.cc/api/%2e%2e/sites/1',
    ]) {
      const rawReq = { url: rawUrl, method: 'GET' } as Request;
      const dotDotRes = apiPathGuardResponse(rawReq);
      expect(dotDotRes, `expected 400 for ${rawUrl}`).not.toBeNull();
      expect(dotDotRes!.status).toBe(400);
      expect((await dotDotRes!.json()).error.code).toBe('bad_request');
    }
  });

  test('rejects non-canonical /api prefix or non-canonical known API namespace with 404 JSON error', async () => {
    const cases: Array<{ method?: string; url: string }> = [
      { url: 'https://arcops.cc/API/sites/1' },
      { url: 'https://arcops.cc/Api/sites/1/customers' },
      { url: 'https://arcops.cc/%61pi/sites/1' },
      { url: 'https://arcops.cc/%41%50%49/sites/1' },
      { url: 'https://arcops.cc/api/Sites/1/customers' },
      { method: 'PATCH', url: 'https://arcops.cc/api/Sites/1' },
      { method: 'DELETE', url: 'https://arcops.cc/api/Sites/1' },
      { url: 'https://arcops.cc/api/%73ites/1' },
      { url: 'https://arcops.cc/api/%53ites/1' },
      { url: 'https://arcops.cc/api/Analytics/1/overview' },
      { url: 'https://arcops.cc/api/Integrations?site_id=1' },
      { url: 'https://arcops.cc/api/Inbox/threads' },
      { url: 'https://arcops.cc/api/Orgs' },
      { url: 'https://arcops.cc/api/Healthz' },
      { url: 'https://arcops.cc/api/Auth/api-keys' },
      { url: 'https://arcops.cc/api/Webhook-Endpoints' },
      { url: 'https://arcops.cc/api/%61nalytics/1/overview' },
    ];

    for (const { method = 'GET', url } of cases) {
      const res = apiPathGuardResponse(new Request(url, { method }));
      expect(res, `expected 404 for ${method} ${url}`).not.toBeNull();
      expect(res!.status).toBe(404);
      expect(res!.headers.get('content-type')).toContain('application/json');
      const body = await res!.json();
      expect(body.error.code).toBe('not_found');
    }
  });

  test('covers every required API namespace in KNOWN_API_NAMESPACES', () => {
    const required = [
      'sites',
      'analytics',
      'integrations',
      'inbox',
      'orgs',
      'invites',
      'actions',
      'settings',
      'directories',
      'auth',
      'billing',
      'webhook-endpoints',
      'widget',
      'workspace',
      'agent',
      'mcp',
      'events',
      'audit',
      'stripe',
      'gsc',
      'bing',
      'yandex',
      'email',
      'github',
      'managed-tools',
      'attention-records',
      'overview',
      'collect',
      'healthz',
    ];
    for (const ns of required) {
      expect(KNOWN_API_NAMESPACES.has(ns), `missing namespace ${ns}`).toBe(true);
    }
  });
});
