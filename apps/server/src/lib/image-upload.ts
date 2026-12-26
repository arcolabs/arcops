import type { NextApiRequest } from '@/lib/http-types';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

export const IDENTITY_IMAGE_MAX_BYTES = 1024 * 1024;

export function identityImageContentType(req: NextApiRequest): string | null {
  const value = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(value)) return null;
  return value === 'image/jpg' ? 'image/jpeg' : value;
}

export async function readImageBody(
  req: NextApiRequest,
  cap = IDENTITY_IMAGE_MAX_BYTES,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > cap) throw new Error('payload_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function detectIdentityImageType(
  body: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (
    body.length >= 8 &&
    body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (body.length >= 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    body.length >= 12 &&
    body.subarray(0, 4).toString('ascii') === 'RIFF' &&
    body.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}
