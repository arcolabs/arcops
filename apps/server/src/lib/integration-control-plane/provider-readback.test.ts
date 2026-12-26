import { describe, expect, test } from 'bun:test';

import { providerReadFetch } from './provider-readback';

describe('provider readback retry', () => {
  test('retries a transient GET response once', async () => {
    const statuses = [503, 200];
    const delays: number[] = [];
    const response = await providerReadFetch(
      'https://provider.example/readback',
      {},
      {
        fetchImpl: async () => new Response(null, { status: statuses.shift() }),
        sleep: async (delay) => {
          delays.push(delay);
        },
      },
    );

    expect(response.status).toBe(200);
    expect(delays).toEqual([150]);
  });

  test('does not retry provider 4xx responses other than 429', async () => {
    let attempts = 0;
    const response = await providerReadFetch(
      'https://provider.example/readback',
      {},
      {
        fetchImpl: async () => {
          attempts += 1;
          return new Response(null, { status: 403 });
        },
        sleep: async () => undefined,
      },
    );

    expect(response.status).toBe(403);
    expect(attempts).toBe(1);
  });

  test('never retries a write request', async () => {
    let attempts = 0;
    const response = await providerReadFetch(
      'https://provider.example/resources',
      { method: 'POST' },
      {
        fetchImpl: async () => {
          attempts += 1;
          return new Response(null, { status: 503 });
        },
        sleep: async () => undefined,
      },
    );

    expect(response.status).toBe(503);
    expect(attempts).toBe(1);
  });

  test('retries transport failures only for reads', async () => {
    let attempts = 0;
    const response = await providerReadFetch(
      'https://provider.example/readback',
      {},
      {
        fetchImpl: async () => {
          attempts += 1;
          if (attempts === 1) throw new TypeError('temporary transport failure');
          return new Response(null, { status: 200 });
        },
        sleep: async () => undefined,
      },
    );

    expect(response.status).toBe(200);
    expect(attempts).toBe(2);
  });
});
