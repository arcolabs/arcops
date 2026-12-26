export type SocialMediaKind = 'image' | 'gif' | 'video';

export type AllowedSocialMediaMime =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/gif'
  | 'video/mp4';

export type SocialMediaValidationResult = {
  contentType: AllowedSocialMediaMime;
  ext: 'jpg' | 'png' | 'webp' | 'gif' | 'mp4';
  mediaKind: SocialMediaKind;
  bytes: number;
};

export class SocialMediaValidationError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SocialMediaValidationError';
  }
}

export const SOCIAL_MEDIA_MAX_BYTES: Record<SocialMediaKind, number> = {
  image: 5 * 1024 * 1024,
  gif: 15 * 1024 * 1024,
  video: 128 * 1024 * 1024,
};

export const SOCIAL_MEDIA_ABSOLUTE_MAX_BYTES = SOCIAL_MEDIA_MAX_BYTES.video;

const ALLOWED_MIME_SET = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
]);

function normalizeDeclaredMime(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!base) return null;
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

export function detectSocialMediaType(buf: Buffer): {
  contentType: AllowedSocialMediaMime;
  ext: 'jpg' | 'png' | 'webp' | 'gif' | 'mp4';
  mediaKind: SocialMediaKind;
} | null {
  if (buf.length >= 8) {
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return { contentType: 'image/png', ext: 'png', mediaKind: 'image' };
    }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { contentType: 'image/jpeg', ext: 'jpg', mediaKind: 'image' };
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { contentType: 'image/webp', ext: 'webp', mediaKind: 'image' };
  }
  if (buf.length >= 6) {
    const gifHeader = buf.toString('ascii', 0, 6);
    if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
      return { contentType: 'image/gif', ext: 'gif', mediaKind: 'gif' };
    }
  }
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    return { contentType: 'video/mp4', ext: 'mp4', mediaKind: 'video' };
  }
  return null;
}

export function validateSocialMediaHeader(
  headBuf: Buffer,
  totalBytes: number,
  declaredContentType?: string | null,
): SocialMediaValidationResult {
  if (!Number.isInteger(totalBytes) || totalBytes <= 0) {
    throw new SocialMediaValidationError(
      422,
      'social_media_empty',
      'Uploaded media file is empty.',
    );
  }
  const declared = normalizeDeclaredMime(declaredContentType);
  if (declared && declared !== 'application/octet-stream' && !ALLOWED_MIME_SET.has(declared)) {
    throw new SocialMediaValidationError(
      415,
      'social_media_type_unsupported',
      `Unsupported media Content-Type '${declared}'. Allowed: image/jpeg, image/png, image/webp, image/gif, video/mp4.`,
    );
  }
  const detected = detectSocialMediaType(headBuf);
  if (!detected) {
    throw new SocialMediaValidationError(
      422,
      'social_media_invalid_signature',
      'File bytes do not match a valid PNG, JPEG, WebP, GIF, or MP4 header.',
    );
  }
  if (declared && declared !== 'application/octet-stream' && declared !== detected.contentType) {
    throw new SocialMediaValidationError(
      422,
      'social_media_type_mismatch',
      `Declared Content-Type '${declared}' does not match detected file type '${detected.contentType}'.`,
    );
  }
  const maxBytes = SOCIAL_MEDIA_MAX_BYTES[detected.mediaKind];
  if (totalBytes > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    throw new SocialMediaValidationError(
      413,
      'social_media_too_large',
      `${detected.mediaKind} upload exceeds the ${maxMb} MB limit.`,
    );
  }
  return {
    ...detected,
    bytes: totalBytes,
  };
}

export function validateSocialMediaBuffer(
  buf: Buffer,
  declaredContentType?: string | null,
): SocialMediaValidationResult {
  return validateSocialMediaHeader(buf.subarray(0, 16), buf.length, declaredContentType);
}

export function inferMediaKindFromUrl(url: string): SocialMediaKind {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.mp4')) return 'video';
    if (pathname.endsWith('.gif')) return 'gif';
  } catch {
    // Fall back to image for unparseable strings; callers validate URLs separately.
  }
  return 'image';
}
