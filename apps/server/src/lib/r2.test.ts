import { describe, expect, test } from 'bun:test';
import { r2 } from './r2';

describe('r2 S3Client config', () => {
  test('uses WHEN_REQUIRED checksum modes for Cloudflare R2 compatibility', async () => {
    expect(await r2.config.requestChecksumCalculation()).toBe('WHEN_REQUIRED');
    expect(await r2.config.responseChecksumValidation()).toBe('WHEN_REQUIRED');
  });
});
