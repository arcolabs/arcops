import { describe, expect, it } from 'bun:test';

import {
  ProviderResponseTooLargeError,
  readBoundedJson,
  readBoundedResponseText,
} from './response';

describe('bounded provider responses', () => {
  it('parses JSON inside the byte limit', async () => {
    expect(await readBoundedJson(new Response('{"ok":true}'), 32)).toEqual({ ok: true });
  });

  it('rejects a declared oversized response before buffering it', async () => {
    const response = new Response('tiny', { headers: { 'content-length': '100' } });
    await expect(readBoundedResponseText(response, 10)).rejects.toBeInstanceOf(
      ProviderResponseTooLargeError,
    );
  });

  it('rejects streamed bytes that cross the cap without trusting metadata', async () => {
    const response = new Response('0123456789');
    await expect(readBoundedResponseText(response, 5)).rejects.toBeInstanceOf(
      ProviderResponseTooLargeError,
    );
  });
});
