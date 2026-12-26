// End-to-end webhook transport test: a real HTTP round-trip against a mock
// consumer that verifies the arcops-signature header exactly as the docs
// sample prescribes (hex(hmac_sha256(secret, "{t}.{raw_body}")) over the raw
// body, ±5min window). Also covers non-2xx recording and the SSRF guard.
import { afterAll, describe, expect, test } from 'bun:test';

import { deliverWebhook, envelopeBody } from './webhook';
import { verifySignatureHeader } from '../signature';
import { EVENT_API_VERSION, type OutboundEnvelope } from '../types';
import { DeliveryFailure } from './failure';

const SECRET = 'whsec_e2e_test_secret';

const envelope: OutboundEnvelope = {
  id: 'evt_test123',
  type: 'ping',
  api_version: EVENT_API_VERSION,
  created_at: new Date('2026-07-18T08:00:00Z'),
  org_id: 'org_test',
  site: null,
  data: { reason: 'webhook_endpoint_test' },
};

type Received = {
  signature: string | null;
  eventId: string | null;
  eventType: string | null;
  rawBody: string;
};

function startMock(status = 200) {
  const received: Received[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      received.push({
        signature: req.headers.get('arcops-signature'),
        eventId: req.headers.get('arcops-event-id'),
        eventType: req.headers.get('arcops-event-type'),
        rawBody: await req.text(),
      });
      return new Response(status === 200 ? 'ok' : 'boom', { status });
    },
  });
  return { server, received, url: `http://localhost:${server.port}/hook` };
}

describe('deliverWebhook', () => {
  const servers: Array<{ stop: () => void }> = [];
  afterAll(() => servers.forEach((s) => s.stop()));

  test('delivers the §3 envelope with a verifiable signature', async () => {
    const mock = startMock(200);
    servers.push(mock.server);

    await deliverWebhook(envelope, { url: mock.url, secret: SECRET });

    expect(mock.received).toHaveLength(1);
    const hit = mock.received[0];
    expect(hit.eventId).toBe('evt_test123');
    expect(hit.eventType).toBe('ping');

    // The consumer-side verification, exactly as documented.
    const result = verifySignatureHeader(SECRET, hit.signature!, hit.rawBody);
    expect(result).toEqual({ ok: true });

    // The raw body IS the envelope JSON.
    const body = JSON.parse(hit.rawBody);
    expect(body).toEqual({
      id: 'evt_test123',
      type: 'ping',
      api_version: EVENT_API_VERSION,
      created_at: '2026-07-18T08:00:00.000Z',
      org_id: 'org_test',
      site: null,
      data: { reason: 'webhook_endpoint_test' },
    });
  });

  test('a wrong secret does not verify against the delivered signature', async () => {
    const mock = startMock(200);
    servers.push(mock.server);

    await deliverWebhook(envelope, { url: mock.url, secret: SECRET });
    const hit = mock.received[0];
    expect(verifySignatureHeader('whsec_wrong', hit.signature!, hit.rawBody).ok).toBe(false);
  });

  test('non-2xx records the status verbatim and is retryable', async () => {
    const mock = startMock(500);
    servers.push(mock.server);

    const err = await deliverWebhook(envelope, { url: mock.url, secret: SECRET }).catch((e) => e);
    expect(err).toBeInstanceOf(DeliveryFailure);
    expect((err as DeliveryFailure).httpStatus).toBe(500);
    expect((err as DeliveryFailure).retryable).toBe(true);
    expect((err as DeliveryFailure).message).toContain('host=localhost');
    expect((err as DeliveryFailure).message).not.toContain('/hook'); // URL path never logged (§11)
  });

  test('SSRF guard rejects internal targets before any HTTP', async () => {
    for (const url of [
      'http://127.0.0.1:1/hook',
      'https://10.0.0.4/hook',
      'https://arcops.cc/api/collect',
    ]) {
      const err = await deliverWebhook(envelope, { url, secret: SECRET }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(
        /url_points_to_internal_network|url_points_to_arcops|url_must_be_https/,
      );
    }
  });

  test('envelopeBody is stable (signature binds to these exact bytes)', () => {
    expect(envelopeBody(envelope)).toBe(
      '{"id":"evt_test123","type":"ping","api_version":"2026-07-17","created_at":"2026-07-18T08:00:00.000Z","org_id":"org_test","site":null,"data":{"reason":"webhook_endpoint_test"}}',
    );
  });
});
