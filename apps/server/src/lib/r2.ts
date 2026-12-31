import crypto from 'crypto';
import { Readable } from 'stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';

export const r2 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT ?? '',
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
  },
  // Cloudflare R2 rejects AWS SDK v3 default flexible CRC32 trailers on streamed
  // PutObjectCommand bodies with an empty-checksum mismatch error.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
  // Default Node http handler has no timeout — a stalled R2 connection during
  // inbound attachment upload would hold the webhook request open forever and
  // tie up the calling CF Worker. Cap connect + request time.
  requestHandler: new NodeHttpHandler({
    connectionTimeout: 5_000,
    requestTimeout: 30_000,
  }),
});

function bucket(): string {
  const b = process.env.R2_BUCKET_NAME;
  if (!b) throw new Error('r2_put_failed: R2_BUCKET_NAME not set');
  return b;
}

// Strip path traversal chars and control chars to produce a safe POSIX filename.
export function safeFilename(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const name = raw
    .replace(/[/\\]/g, '_')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  return name || fallback;
}

export async function putAttachment(opts: {
  siteId: number;
  messageId: number;
  idx: number;
  filename: string;
  contentType: string;
  body: Buffer;
  /** Override the auto-generated key (e.g. for outbound messages without a DB row ID). */
  keyOverride?: string;
}): Promise<{ storageKey: string; sha256: string; size: number }> {
  const b = bucket();
  const key =
    opts.keyOverride ??
    `inbox/${opts.siteId}/${opts.messageId}/${opts.idx}-${safeFilename(opts.filename, 'attachment.bin')}`;
  const sha256 = crypto.createHash('sha256').update(opts.body).digest('hex');
  try {
    await r2.send(
      new PutObjectCommand({
        Bucket: b,
        Key: key,
        Body: opts.body,
        ContentType: opts.contentType,
        ContentLength: opts.body.length,
      }),
    );
  } catch (err) {
    throw new Error(`r2_put_failed: ${(err as Error).message}`);
  }
  return { storageKey: key, sha256, size: opts.body.length };
}

export async function putIdentityImage(opts: {
  kind: 'users' | 'workspaces';
  id: string;
  contentType: string;
  body: Buffer;
}): Promise<{ url: string; storageKey: string }> {
  const publicUrl = process.env.R2_PUBLIC_URL;
  if (!publicUrl) throw new Error('r2_put_failed: R2_PUBLIC_URL not set');
  const b = bucket();
  const safeId = opts.id.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('r2_put_failed: invalid identity id');
  const key = `${opts.kind}/${safeId}/image`;
  try {
    await r2.send(
      new PutObjectCommand({
        Bucket: b,
        Key: key,
        Body: opts.body,
        ContentType: opts.contentType,
        ContentLength: opts.body.length,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  } catch (err) {
    throw new Error(`r2_put_failed: ${(err as Error).message}`);
  }
  const base = publicUrl.replace(/\/+$/, '');
  return { url: `${base}/${key}?v=${Date.now()}`, storageKey: key };
}

export async function putChatImage(opts: {
  siteId: number;
  contentType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  body: Buffer;
}): Promise<{ url: string; storageKey: string }> {
  const publicUrl = process.env.R2_PUBLIC_URL;
  if (!publicUrl) throw new Error('r2_put_failed: R2_PUBLIC_URL not set');
  const b = bucket();
  const ext =
    opts.contentType === 'image/png'
      ? 'png'
      : opts.contentType === 'image/webp'
        ? 'webp'
        : opts.contentType === 'image/gif'
          ? 'gif'
          : 'jpg';
  const rand = crypto.randomBytes(8).toString('hex');
  const key = `chat/${opts.siteId}/${Date.now()}-${rand}.${ext}`;
  try {
    await r2.send(
      new PutObjectCommand({
        Bucket: b,
        Key: key,
        Body: opts.body,
        ContentType: opts.contentType,
        ContentLength: opts.body.length,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  } catch (err) {
    throw new Error(`r2_put_failed: ${(err as Error).message}`);
  }
  const base = publicUrl.replace(/\/+$/, '');
  return { url: `${base}/${key}`, storageKey: key };
}

export async function putSocialMedia(opts: {
  siteId: number;
  contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | 'video/mp4';
  ext: 'jpg' | 'png' | 'webp' | 'gif' | 'mp4';
  body: Buffer | Readable;
  contentLength?: number;
}): Promise<{ url: string; key: string }> {
  const publicUrl = process.env.R2_PUBLIC_URL;
  if (!publicUrl) throw new Error('r2_put_failed: R2_PUBLIC_URL not set');
  const b = bucket();
  const key = `social/${opts.siteId}/${crypto.randomUUID()}.${opts.ext}`;
  const contentLength = Buffer.isBuffer(opts.body) ? opts.body.length : opts.contentLength;
  if (typeof contentLength !== 'number' || !Number.isInteger(contentLength) || contentLength <= 0) {
    throw new Error('r2_put_failed: contentLength required for streaming social media upload');
  }
  try {
    await r2.send(
      new PutObjectCommand({
        Bucket: b,
        Key: key,
        Body: opts.body,
        ContentType: opts.contentType,
        ContentLength: contentLength,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
  } catch (err) {
    throw new Error(`r2_put_failed: ${(err as Error).message}`);
  }
  const base = publicUrl.replace(/\/+$/, '');
  return { url: `${base}/${key}`, key };
}

export async function getAttachmentStream(storageKey: string): Promise<Readable> {
  const res = await r2.send(new GetObjectCommand({ Bucket: bucket(), Key: storageKey }));
  if (!res.Body) throw new Error('r2_get_failed: empty body');
  return res.Body as unknown as Readable;
}

export async function getAttachmentBuffer(storageKey: string): Promise<Buffer> {
  const stream = await getAttachmentStream(storageKey);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// Signing here is synchronous because the durable handoff builder runs inside
// a transaction callback. The capability lives in task_json, not in the
// agent-visible runner task; the 32 random bytes identify the R2 object.
export function presignPreviewUpload(token: string, now = new Date()): string {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('invalid_preview_token');
  const endpoint = process.env.R2_ENDPOINT;
  const accessKey = process.env.R2_ACCESS_KEY_ID;
  const secret = process.env.R2_SECRET_ACCESS_KEY;
  if (!endpoint || !accessKey || !secret) throw new Error('preview_storage_unavailable');
  const url = new URL(endpoint);
  const key = `${bucket()}/previews/${token}.tar.gz`;
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${key}`;
  const date = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const scope = `${day}/auto/s3/aws4_request`;
  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  url.searchParams.set('X-Amz-Credential', `${accessKey}/${scope}`);
  url.searchParams.set('X-Amz-Date', date);
  url.searchParams.set('X-Amz-Expires', '10800');
  url.searchParams.set('X-Amz-SignedHeaders', 'host');
  const encode = (value: string) =>
    encodeURIComponent(value).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const query = [...url.searchParams.entries()]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join('&');
  const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
  const hmac = (key: Buffer | string, value: string) =>
    crypto.createHmac('sha256', key).update(value).digest();
  const request = `PUT\n${url.pathname}\n${query}\nhost:${url.host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${hash(request)}`;
  const signatureKey = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), 'auto'), 's3'), 'aws4_request');
  url.searchParams.set('X-Amz-Signature', hmac(signatureKey, stringToSign).toString('hex'));
  return url.toString();
}

export async function getPreviewArchive(
  token: string,
): Promise<{ body: Buffer; modifiedAt: number } | null> {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  try {
    const result = await r2.send(
      new GetObjectCommand({ Bucket: bucket(), Key: `previews/${token}.tar.gz` }),
    );
    if (!result.LastModified || Date.now() - result.LastModified.getTime() > 30 * 86400_000)
      return null;
    if (!result.Body || !result.ContentLength || result.ContentLength > 50_000_000) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of result.Body as unknown as Readable) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += data.length;
      if (total > 50_000_000) return null;
      chunks.push(data);
    }
    return { body: Buffer.concat(chunks), modifiedAt: result.LastModified.getTime() };
  } catch (error) {
    if (['NoSuchKey', 'NotFound'].includes((error as { name?: string }).name ?? '')) return null;
    throw error;
  }
}

export async function deleteObject(storageKey: string): Promise<void> {
  const b = process.env.R2_BUCKET_NAME;
  if (!b || !storageKey) return;
  await r2.send(new DeleteObjectCommand({ Bucket: b, Key: storageKey }));
}

// Kept as the building block for future thread/message delete APIs.
// Nightly orphan sweep lives in inbox-orphan-sweep.ts.
export async function deleteAttachmentsByMessage(siteId: number, messageId: number): Promise<void> {
  const b = process.env.R2_BUCKET_NAME;
  if (!b) return;
  const prefix = `inbox/${siteId}/${messageId}/`;
  let continuationToken: string | undefined;
  do {
    const list = await r2.send(
      new ListObjectsV2Command({
        Bucket: b,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );
    for (const obj of list.Contents ?? []) {
      if (obj.Key) await r2.send(new DeleteObjectCommand({ Bucket: b, Key: obj.Key }));
    }
    continuationToken = list.IsTruncated ? list.NextContinuationToken : undefined;
  } while (continuationToken);
}
