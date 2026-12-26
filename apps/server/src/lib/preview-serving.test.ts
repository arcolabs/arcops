import { describe, expect, spyOn, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import {
  previewResponse,
  safePreviewPath,
  servePreview,
  unpackPreviewArchive,
} from './preview-serving';
import { r2 } from './r2';

function archive(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write('0000644\0', 100);
  header.write(content.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('0', 156);
  return gzipSync(Buffer.concat([header, Buffer.from(content), Buffer.alloc(1024)]));
}

describe('static preview hosting boundary', () => {
  test('serves a parsed index with CSP and noindex on both success and errors', async () => {
    const files = unpackPreviewArchive(archive('index.html', '<h1>Preview</h1>'));
    const response = previewResponse(files, 'index.html');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Security-Policy')).toContain('sandbox; default-src');
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(await response.text()).toContain('Preview');
    const missing = previewResponse(files, 'assets/../../index.html');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Content-Security-Policy')).toContain('sandbox');
  });
  test('rejects traversal and an unknown token without contacting storage', async () => {
    expect(safePreviewPath('../index.html')).toBe(false);
    expect(safePreviewPath('assets/%2e%2e/foo')).toBe(false);
    expect((await servePreview('bad-token', 'index.html')).status).toBe(404);
  });
  test('returns 404 with security headers for a well-formed unknown token', async () => {
    const send = spyOn(r2, 'send').mockImplementation(
      () => Promise.reject(Object.assign(new Error('missing'), { name: 'NoSuchKey' })) as never,
    );
    const previous = process.env.R2_BUCKET_NAME;
    process.env.R2_BUCKET_NAME = 'preview-test';
    try {
      const response = await servePreview('a'.repeat(64), 'index.html');
      expect(response.status).toBe(404);
      expect(response.headers.get('Content-Security-Policy')).toContain('sandbox');
    } finally {
      send.mockRestore();
      if (previous === undefined) delete process.env.R2_BUCKET_NAME;
      else process.env.R2_BUCKET_NAME = previous;
    }
  });
  test('returns 404 for an archive older than 30 days', async () => {
    const send = spyOn(r2, 'send').mockImplementation(
      () => Promise.resolve({ LastModified: new Date(Date.now() - 31 * 86400_000) }) as never,
    );
    const previous = process.env.R2_BUCKET_NAME;
    process.env.R2_BUCKET_NAME = 'preview-test';
    try {
      const response = await servePreview('b'.repeat(64), 'index.html');
      expect(response.status).toBe(404);
      expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    } finally {
      send.mockRestore();
      if (previous === undefined) delete process.env.R2_BUCKET_NAME;
      else process.env.R2_BUCKET_NAME = previous;
    }
  });
  test('rejects unsafe names from a forged archive', () => {
    expect(() => unpackPreviewArchive(archive('../index.html', 'unsafe'))).toThrow();
  });
});
