import { afterEach, describe, expect, it } from 'bun:test';

process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/arcops';
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);

const { listGa4PropertiesDetailed } = await import('./gsc');

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('listGa4PropertiesDetailed', () => {
  it('returns mapped GA4 properties and null error on 200', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          accountSummaries: [
            {
              displayName: 'Arco Labs',
              propertySummaries: [
                { property: 'properties/123456', displayName: 'Arcops Web' },
                { property: 'properties/789012', displayName: '  ' },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const result = await listGa4PropertiesDetailed('test-access-token');
    expect(result).toEqual({
      properties: [
        { propertyId: 'properties/123456', displayName: 'Arcops Web', accountName: 'Arco Labs' },
        {
          propertyId: 'properties/789012',
          displayName: 'properties/789012',
          accountName: 'Arco Labs',
        },
      ],
      error: null,
    });
  });

  it('surfaces friendly error when Google Analytics Admin API is disabled (403)', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message:
              'Google Analytics Admin API has not been used in project 306746465157 before or it is disabled.',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const result = await listGa4PropertiesDetailed('test-access-token');
    expect(result).toEqual({
      properties: [],
      error: 'Google Analytics Admin API is not enabled on the Google Cloud OAuth project.',
    });
  });

  it('surfaces permission denied error for generic 403', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Caller does not have permission',
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const result = await listGa4PropertiesDetailed('test-access-token');
    expect(result).toEqual({
      properties: [],
      error:
        'Google Analytics permission denied for this Google account. Verify GA4 access or reconnect Google.',
    });
  });
});
