import { gunzipSync } from 'node:zlib';
import { getPreviewArchive } from '@/lib/r2';

const MAX_UNPACKED = 60_000_000;
const MAX_CACHE = 200_000_000;
const TTL = 300_000;
const EXPIRY = 30 * 86400_000;
const CSP =
  "sandbox; default-src 'none'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:";

type Entry = { files: Map<string, Buffer>; size: number; expires: number; modifiedAt: number };
const cache = new Map<string, Entry>();
let cacheBytes = 0;

export function unpackPreviewArchive(archive: Buffer): Map<string, Buffer> {
  const data = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED });
  const files = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= data.length;) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.toString('utf8', 0, 100).split('\0', 1)[0]!;
    const octal = header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim();
    const size = Number.parseInt(octal, 8);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_UNPACKED)
      throw new Error('invalid_preview_archive');
    const start = offset + 512;
    const end = start + size;
    if (end > data.length) throw new Error('invalid_preview_archive');
    if (header[156] !== 48 && header[156] !== 0) throw new Error('invalid_preview_archive');
    if (!safePreviewPath(name) || files.has(name)) throw new Error('invalid_preview_archive');
    files.set(name, data.subarray(start, end));
    offset = start + Math.ceil(size / 512) * 512;
  }
  if (!files.has('index.html')) throw new Error('invalid_preview_archive');
  return files;
}

export function safePreviewPath(path: string): boolean {
  if (path.includes('..') || path.includes('\\') || path.includes('\0')) return false;
  return (
    path === 'index.html' ||
    path === 'seo.json' ||
    /^assets\/[a-f0-9]{24}(?:\.[a-z0-9]{1,8})?$/.test(path)
  );
}

const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export function previewResponse(files: Map<string, Buffer> | null, path: string): Response {
  const headers = new Headers({
    'Content-Security-Policy': CSP,
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  });
  if (!safePreviewPath(path) || !files?.has(path)) {
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    return new Response('Not found', { status: 404, headers });
  }
  const extension = path.slice(path.lastIndexOf('.'));
  headers.set('Content-Type', types[extension] ?? 'application/octet-stream');
  return new Response(new Uint8Array(files.get(path)!), { headers });
}

export async function servePreview(token: string, path: string): Promise<Response> {
  if (!/^[a-f0-9]{64}$/.test(token) || !safePreviewPath(path)) return previewResponse(null, path);
  let entry = cache.get(token);
  if (entry && (entry.expires < Date.now() || Date.now() - entry.modifiedAt > EXPIRY)) {
    cache.delete(token);
    cacheBytes -= entry.size;
    entry = undefined;
  }
  if (!entry) {
    const archive = await getPreviewArchive(token);
    if (!archive) return previewResponse(null, path);
    try {
      const files = unpackPreviewArchive(archive.body);
      const size = [...files.values()].reduce((sum, file) => sum + file.length, 0);
      entry = { files, size, expires: Date.now() + TTL, modifiedAt: archive.modifiedAt };
      while (cacheBytes + size > MAX_CACHE && cache.size > 0) {
        const oldest = cache.keys().next().value!;
        cacheBytes -= cache.get(oldest)!.size;
        cache.delete(oldest);
      }
      if (size <= MAX_CACHE) {
        cache.set(token, entry);
        cacheBytes += size;
      }
    } catch {
      return previewResponse(null, path);
    }
  } else {
    cache.delete(token);
    cache.set(token, entry);
  }
  return previewResponse(entry.files, path);
}
