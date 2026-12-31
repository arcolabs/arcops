import { describe, expect, test } from 'bun:test';
import {
  buildWidgetAttachmentStorageKey,
  readRequestBodyCapped,
  sanitizePageUrl,
  validateWidgetAttachment,
} from './attachments';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'ascii');
const VALID_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

describe('widget attachment validation & R2 keys', () => {
  test('accepts valid magic-byte images, PDF, ZIP, and clean text/JSON', () => {
    expect(
      validateWidgetAttachment({
        filename: 'shot.png',
        declaredMime: 'image/png',
        content: VALID_PNG,
        maxFileBytes: 1024 * 1024,
      }).contentType,
    ).toBe('image/png');

    expect(
      validateWidgetAttachment({
        filename: 'photo.jpg',
        declaredMime: 'image/jpeg',
        content: VALID_JPEG,
        maxFileBytes: 1024 * 1024,
      }).contentType,
    ).toBe('image/jpeg');

    expect(
      validateWidgetAttachment({
        filename: 'doc.pdf',
        declaredMime: 'application/pdf',
        content: VALID_PDF,
        maxFileBytes: 1024 * 1024,
      }).contentType,
    ).toBe('application/pdf');

    expect(
      validateWidgetAttachment({
        filename: 'logs.zip',
        declaredMime: 'application/zip',
        content: VALID_ZIP,
        maxFileBytes: 1024 * 1024,
      }).contentType,
    ).toBe('application/zip');

    expect(
      validateWidgetAttachment({
        filename: 'data.json',
        declaredMime: 'application/json',
        content: Buffer.from('{"ok":true}', 'utf8'),
        maxFileBytes: 1024 * 1024,
      }).contentType,
    ).toBe('application/json');
  });

  test('rejects SVG, HTML, JS, executables, and spoofed MIME types', () => {
    expect(() =>
      validateWidgetAttachment({
        filename: 'xss.svg',
        declaredMime: 'image/svg+xml',
        content: Buffer.from('<svg onload="alert(1)"></svg>'),
        maxFileBytes: 1024 * 1024,
      }),
    ).toThrow(/not allowed/i);

    expect(() =>
      validateWidgetAttachment({
        filename: 'page.html',
        declaredMime: 'text/plain',
        content: Buffer.from('<!doctype html><script>alert(1)</script>'),
        maxFileBytes: 1024 * 1024,
      }),
    ).toThrow(/not allowed/i);

    // SVG disguised with .txt extension and text/plain MIME
    expect(() =>
      validateWidgetAttachment({
        filename: 'innocent.txt',
        declaredMime: 'text/plain',
        content: Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        maxFileBytes: 1024 * 1024,
      }),
    ).toThrow(/Active markup|not allowed/i);

    // HTML disguised with image/png MIME
    expect(() =>
      validateWidgetAttachment({
        filename: 'fake.png',
        declaredMime: 'image/png',
        content: Buffer.from('<html><body>xss</body></html>'),
        maxFileBytes: 1024 * 1024,
      }),
    ).toThrow(/does not match/i);

    // Windows PE executable disguised as text/plain
    expect(() =>
      validateWidgetAttachment({
        filename: 'payload.txt',
        declaredMime: 'text/plain',
        content: Buffer.from([0x4d, 0x5a, 0x90, 0x00]),
        maxFileBytes: 1024 * 1024,
      }),
    ).toThrow(/Active markup|not allowed/i);

    // Malformed JSON
    expect(() =>
      validateWidgetAttachment({
        filename: 'bad.json',
        declaredMime: 'application/json',
        content: Buffer.from('{bad'),
        maxFileBytes: 1024 * 1024,
      }),
    ).toThrow(/malformed/i);
  });

  test('enforces per-file size limit', () => {
    expect(() =>
      validateWidgetAttachment({
        filename: 'big.txt',
        declaredMime: 'text/plain',
        content: Buffer.alloc(1025, 0x41),
        maxFileBytes: 1024,
      }),
    ).toThrow(/exceeds maximum size/i);
  });

  test('generates unguessable 96-bit entropy R2 keys under inbox/${siteId}/${messageId}/', () => {
    const k1 = buildWidgetAttachmentStorageKey(7, 99, 0, '../../secret name.png');
    const k2 = buildWidgetAttachmentStorageKey(7, 99, 0, '../../secret name.png');
    expect(k1).toMatch(/^inbox\/7\/99\/0-[0-9a-f]{24}-\.\._\.\._secret name\.png$/);
    expect(k1).not.toBe(k2);
  });

  test('aborts oversized streaming request bodies before buffering', async () => {
    const req = new Request('https://arcops.cc/api/widget/threads', {
      method: 'POST',
      body: new Uint8Array(2048),
    });
    await expect(readRequestBodyCapped(req, 1024)).rejects.toThrow(/exceeds size limit/i);
  });

  test('Adv1: sanitizePageUrl strips credentials, query params, and hash fragments', () => {
    expect(sanitizePageUrl('https://user:pass@app.example.com/billing?code=secret#frag')).toBe(
      'https://app.example.com/billing',
    );
    expect(sanitizePageUrl('http://localhost:3000/settings?token=abc')).toBe(
      'http://localhost:3000/settings',
    );
    expect(sanitizePageUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizePageUrl('ftp://files.example.com/a')).toBeUndefined();
  });
});
