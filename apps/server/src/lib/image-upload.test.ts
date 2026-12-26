import { describe, expect, test } from 'bun:test';

import { detectIdentityImageType } from '@/lib/image-upload';

describe('detectIdentityImageType', () => {
  test('recognizes supported image signatures', () => {
    expect(
      detectIdentityImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe('image/png');
    expect(detectIdentityImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectIdentityImageType(Buffer.from('RIFF1234WEBP', 'ascii'))).toBe('image/webp');
  });

  test('rejects files whose content is not an image', () => {
    expect(detectIdentityImageType(Buffer.from('<script>alert(1)</script>'))).toBeNull();
    expect(detectIdentityImageType(Buffer.alloc(0))).toBeNull();
  });
});
