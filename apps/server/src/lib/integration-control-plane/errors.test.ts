import { describe, expect, it } from 'bun:test';

import { sendIntegrationError } from './errors';

function responseRecorder() {
  const recorded: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) {
      recorded.status = code;
      return this;
    },
    json(body: unknown) {
      recorded.body = body;
      return this;
    },
  };
  return { recorded, res: res as any };
}

describe('integration error boundary', () => {
  it('never copies secret, provider, or tenant markers into response or logs', () => {
    const markers = [
      'whsec_ORG_B_PROPERTY_ACCOUNT_MARKER',
      'sk_test_ORG_B_TOKEN_MARKER',
      'eyJwcm92aWRlcl9hY2NvdW50IjoiT1JHLUIifQ==',
    ];
    for (const marker of markers) {
      const { recorded, res } = responseRecorder();
      const logs: string[] = [];
      const original = console.error;
      console.error = (...parts: unknown[]) => logs.push(parts.map(String).join(' '));
      try {
        sendIntegrationError(
          res,
          'grant_reconnect_required',
          new Error(`provider rejected ${marker}`),
        );
      } finally {
        console.error = original;
      }
      expect(recorded.status).toBe(409);
      expect(JSON.stringify(recorded.body)).not.toContain(marker);
      expect(logs.join('\n')).not.toContain(marker);
      expect(logs).toEqual(['[integration] grant_reconnect_required']);
    }
  });
});
