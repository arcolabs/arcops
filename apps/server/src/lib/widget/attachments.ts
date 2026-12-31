import crypto from 'node:crypto';
import { safeFilename } from '@/lib/r2';
import { ApiError } from '@/lib/api-error';

export const WIDGET_MAX_ATTACHMENTS = 3;
export const WIDGET_DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const WIDGET_MIN_ATTACHMENT_BYTES = 1 * 1024 * 1024;
export const WIDGET_MAX_ATTACHMENT_BYTES_CAP = 20 * 1024 * 1024;
export const WIDGET_MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// Extra headroom above total attachment cap for multipart framing + text fields.
export const WIDGET_MAX_REQUEST_BODY_BYTES = WIDGET_MAX_TOTAL_ATTACHMENT_BYTES + 1 * 1024 * 1024;

export const WIDGET_ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
  'application/zip',
]);

export const WIDGET_INLINE_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const FORBIDDEN_EXTENSIONS = new Set([
  '.svg',
  '.svgz',
  '.html',
  '.htm',
  '.xhtml',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.sh',
  '.php',
  '.jsp',
  '.asp',
  '.aspx',
  '.msi',
  '.scr',
  '.ps1',
]);

const BINARY_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'application/zip',
]);

const TEXT_MIME_TYPES = new Set(['text/plain', 'text/csv', 'application/json']);

export interface ValidatedWidgetAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return '';
  return name.slice(dot).toLowerCase();
}

function detectBinaryMime(buf: Buffer): string | null {
  if (buf.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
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
      return 'image/png';
    }
  }
  if (buf.length >= 3) {
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
  }
  if (buf.length >= 6) {
    // GIF: GIF87a / GIF89a
    const head = buf.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (buf.length >= 12) {
    // WEBP: RIFF....WEBP
    if (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
  }
  if (buf.length >= 5) {
    // PDF: %PDF-
    if (buf.subarray(0, 5).toString('ascii') === '%PDF-') {
      return 'application/pdf';
    }
  }
  if (buf.length >= 4) {
    // ZIP: PK\x03\x04, PK\x05\x06, PK\x07\x08
    if (
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      ((buf[2] === 0x03 && buf[3] === 0x04) ||
        (buf[2] === 0x05 && buf[3] === 0x06) ||
        (buf[2] === 0x07 && buf[3] === 0x08))
    ) {
      return 'application/zip';
    }
  }
  return null;
}

function looksLikeExecutableOrActiveMarkup(buf: Buffer): boolean {
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true; // PE/MZ
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return true; // ELF
  }
  if (buf.length >= 4) {
    const mach = buf.readUInt32BE(0);
    if (
      mach === 0xfeedface ||
      mach === 0xfeedfacf ||
      mach === 0xcefaedfe ||
      mach === 0xcffaedfe ||
      mach === 0xcafebabe
    ) {
      return true; // Mach-O / Java class
    }
  }
  if (buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return true; // #! script

  const sample = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8').toLowerCase();
  const trimmed = sample.replace(/^\ufeff/, '').trimStart();
  if (
    trimmed.startsWith('<!doctype html') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<svg') ||
    trimmed.startsWith('<script') ||
    (trimmed.startsWith('<?xml') && sample.includes('<svg'))
  ) {
    return true;
  }
  return false;
}

function isLikelyUtf8Text(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0x00) return false;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample);
    return true;
  } catch {
    return false;
  }
}

function normalizeDeclaredMime(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.split(';')[0]?.trim().toLowerCase() ?? '';
}

/**
 * Validate a single widget attachment against the allowlist, magic bytes,
 * dangerous-content filters, and per-file size cap. Always returns a canonical
 * validated MIME type (never trusts the raw client Content-Type header).
 */
export function validateWidgetAttachment(input: {
  filename: string;
  declaredMime: string;
  content: Buffer;
  maxFileBytes: number;
}): ValidatedWidgetAttachment {
  const cleanedName = safeFilename(input.filename, 'attachment.bin').slice(0, 180);
  const ext = fileExtension(cleanedName);
  if (FORBIDDEN_EXTENSIONS.has(ext)) {
    throw new ApiError({
      code: 'attachment_type_forbidden',
      httpStatus: 400,
      message: `File type ${ext || 'unknown'} is not allowed.`,
    });
  }

  if (input.content.length === 0) {
    throw new ApiError({
      code: 'attachment_empty',
      httpStatus: 400,
      message: 'Empty attachments are not allowed.',
    });
  }

  if (input.content.length > input.maxFileBytes) {
    throw new ApiError({
      code: 'attachment_too_large',
      httpStatus: 413,
      message: `Attachment exceeds maximum size of ${input.maxFileBytes} bytes.`,
    });
  }

  const declared = normalizeDeclaredMime(input.declaredMime);
  if (declared && !WIDGET_ALLOWED_MIME_TYPES.has(declared)) {
    throw new ApiError({
      code: 'attachment_type_forbidden',
      httpStatus: 400,
      message: `MIME type ${declared} is not allowed.`,
    });
  }

  const detectedBinary = detectBinaryMime(input.content);

  if (BINARY_MIME_TYPES.has(declared)) {
    if (!detectedBinary || detectedBinary !== declared) {
      throw new ApiError({
        code: 'attachment_mime_mismatch',
        httpStatus: 400,
        message: 'Attachment content does not match declared file type.',
      });
    }
    return {
      filename: cleanedName,
      contentType: detectedBinary,
      content: input.content,
    };
  }

  if (detectedBinary && WIDGET_ALLOWED_MIME_TYPES.has(detectedBinary)) {
    return {
      filename: cleanedName,
      contentType: detectedBinary,
      content: input.content,
    };
  }

  if (looksLikeExecutableOrActiveMarkup(input.content)) {
    throw new ApiError({
      code: 'attachment_type_forbidden',
      httpStatus: 400,
      message: 'Active markup and executable files are not allowed.',
    });
  }

  if (TEXT_MIME_TYPES.has(declared)) {
    if (!isLikelyUtf8Text(input.content)) {
      throw new ApiError({
        code: 'attachment_mime_mismatch',
        httpStatus: 400,
        message: 'Text attachment contains invalid or binary data.',
      });
    }
    if (declared === 'application/json') {
      try {
        JSON.parse(input.content.toString('utf8'));
      } catch {
        throw new ApiError({
          code: 'attachment_mime_mismatch',
          httpStatus: 400,
          message: 'JSON attachment is malformed.',
        });
      }
    }
    return {
      filename: cleanedName,
      contentType: declared,
      content: input.content,
    };
  }

  throw new ApiError({
    code: 'attachment_type_forbidden',
    httpStatus: 400,
    message: 'Unsupported attachment file type.',
  });
}

/**
 * Generates an unguessable R2 object key with 96 bits (12 random bytes / 24 hex chars)
 * of entropy under the existing `inbox/${siteId}/${messageId}/` prefix so both
 * `sweepOrphanAttachments()` and `deleteAttachmentsByMessage()` remain compatible.
 */
export function buildWidgetAttachmentStorageKey(
  siteId: number,
  messageId: number | string,
  idx: number,
  filename: string,
): string {
  const rand12Hex = crypto.randomBytes(12).toString('hex');
  const safe = safeFilename(filename, 'attachment.bin').slice(0, 120);
  return `inbox/${siteId}/${messageId}/${idx}-${rand12Hex}-${safe}`;
}

/**
 * Generates a pre-transaction R2 object key using a UUID segment so attachments
 * can be uploaded BEFORE the DB transaction commits (matches email/outbound flow).
 */
export function buildWidgetAttachmentUploadKey(
  siteId: number,
  uploadGroupId: string,
  idx: number,
  filename: string,
): string {
  return buildWidgetAttachmentStorageKey(siteId, `ww-${uploadGroupId}`, idx, filename);
}

/**
 * Read a Web Request body with a hard streaming byte cap so oversized payloads
 * are aborted before buffering into memory (prevents OOM).
 */
export async function readRequestBodyCapped(request: Request, maxBytes: number): Promise<Buffer> {
  const declaredLen = request.headers.get('content-length');
  if (declaredLen) {
    const parsed = Number(declaredLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new ApiError({
        code: 'payload_too_large',
        httpStatus: 413,
        message: 'Request payload exceeds size limit.',
      });
    }
  }
  if (!request.body) return Buffer.alloc(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ApiError({
          code: 'payload_too_large',
          httpStatus: 413,
          message: 'Request payload exceeds size limit.',
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

export interface ParsedWidgetSubmission {
  subject?: string;
  body: string;
  pageUrl?: string;
  email?: string;
  hasAttachmentField?: boolean;
  attachments: ValidatedWidgetAttachment[];
}

function hasNonEmptyAttachmentField(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === 'string') return raw.trim().length > 0;
  return true;
}

/**
 * Parse and validate either JSON or multipart/form-data widget submission
 * with streaming byte caps enforced before buffering.
 */
export async function parseWidgetSubmission(
  request: Request,
  opts: { maxFileBytes: number; requireSubject: boolean; forbidAttachments?: boolean },
): Promise<ParsedWidgetSubmission> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase();

  if (contentType.includes('multipart/form-data')) {
    const cappedBody = await readRequestBodyCapped(request, WIDGET_MAX_REQUEST_BODY_BYTES);
    const boundedRequest = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: new Uint8Array(cappedBody),
    });

    let formData: FormData;
    try {
      formData = await boundedRequest.formData();
    } catch {
      throw new ApiError({
        code: 'invalid_multipart',
        httpStatus: 400,
        message: 'Could not parse multipart form data.',
      });
    }

    const rawSubject = formData.get('subject');
    const rawBody = formData.get('body');
    const rawPageUrl = formData.get('pageUrl');
    const rawEmail = formData.get('email');
    const subject = typeof rawSubject === 'string' ? rawSubject.trim() : '';
    const body = typeof rawBody === 'string' ? rawBody.trim() : '';
    const pageUrl = typeof rawPageUrl === 'string' ? rawPageUrl.trim() : undefined;
    const email = typeof rawEmail === 'string' ? rawEmail.trim() : undefined;

    const rawFiles: File[] = [];
    for (const entry of formData.getAll('attachments')) {
      if (entry instanceof File) rawFiles.push(entry);
    }
    const hasAttachmentIdsField =
      hasNonEmptyAttachmentField(formData.get('attachmentIds')) ||
      hasNonEmptyAttachmentField(formData.get('attachment_ids'));
    const hasAttachmentField = rawFiles.length > 0 || hasAttachmentIdsField;

    if (opts.forbidAttachments && hasAttachmentField) {
      throw new ApiError({
        code: 'guest_attachments_forbidden',
        httpStatus: 403,
        message: 'Attachments are not allowed for guest messages.',
      });
    }

    if (opts.requireSubject && (!subject || subject.length > 200)) {
      throw new ApiError({
        code: 'invalid_subject',
        httpStatus: 400,
        message: 'Subject is required (1-200 characters).',
      });
    }
    if (!body || body.length > 10_000) {
      throw new ApiError({
        code: 'invalid_body',
        httpStatus: 400,
        message: 'Message body is required (1-10000 characters).',
      });
    }

    if (rawFiles.length > WIDGET_MAX_ATTACHMENTS) {
      throw new ApiError({
        code: 'too_many_attachments',
        httpStatus: 413,
        message: `At most ${WIDGET_MAX_ATTACHMENTS} attachments are allowed.`,
      });
    }

    let totalBytes = 0;
    const validated: ValidatedWidgetAttachment[] = [];
    for (const file of rawFiles) {
      if (file.size > opts.maxFileBytes) {
        throw new ApiError({
          code: 'attachment_too_large',
          httpStatus: 413,
          message: `Attachment exceeds maximum size of ${opts.maxFileBytes} bytes.`,
        });
      }
      totalBytes += file.size;
      if (totalBytes > WIDGET_MAX_TOTAL_ATTACHMENT_BYTES) {
        throw new ApiError({
          code: 'attachments_too_large',
          httpStatus: 413,
          message: 'Total attachments exceed the 20MB cap.',
        });
      }
      const content = Buffer.from(await file.arrayBuffer());
      validated.push(
        validateWidgetAttachment({
          filename: file.name || 'attachment.bin',
          declaredMime: file.type || '',
          content,
          maxFileBytes: opts.maxFileBytes,
        }),
      );
    }

    return {
      subject: opts.requireSubject ? subject : subject || undefined,
      body,
      pageUrl: sanitizePageUrl(pageUrl),
      email,
      hasAttachmentField,
      attachments: validated,
    };
  }

  // JSON path: strict 64 KiB cap
  const capped = await readRequestBodyCapped(request, 64 * 1024);
  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(capped.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    json = parsed as Record<string, unknown>;
  } catch {
    throw new ApiError({
      code: 'invalid_json',
      httpStatus: 400,
      message: 'Request body must be valid JSON.',
    });
  }

  const subject = typeof json.subject === 'string' ? json.subject.trim() : '';
  const body = typeof json.body === 'string' ? json.body.trim() : '';
  const pageUrl = typeof json.pageUrl === 'string' ? json.pageUrl.trim() : undefined;
  const email = typeof json.email === 'string' ? json.email.trim() : undefined;
  const hasAttachmentField =
    hasNonEmptyAttachmentField(json.attachments) ||
    hasNonEmptyAttachmentField(json.attachmentIds) ||
    hasNonEmptyAttachmentField(json.attachment_ids);

  if (opts.forbidAttachments && hasAttachmentField) {
    throw new ApiError({
      code: 'guest_attachments_forbidden',
      httpStatus: 403,
      message: 'Attachments are not allowed for guest messages.',
    });
  }

  if (opts.requireSubject && (!subject || subject.length > 200)) {
    throw new ApiError({
      code: 'invalid_subject',
      httpStatus: 400,
      message: 'Subject is required (1-200 characters).',
    });
  }
  if (!body || body.length > 10_000) {
    throw new ApiError({
      code: 'invalid_body',
      httpStatus: 400,
      message: 'Message body is required (1-10000 characters).',
    });
  }

  return {
    subject: opts.requireSubject ? subject : subject || undefined,
    body,
    pageUrl: sanitizePageUrl(pageUrl),
    email,
    hasAttachmentField,
    attachments: [],
  };
}

export function sanitizePageUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
    // Strip credentials (username/password), query params, and hash fragments.
    return `${u.origin}${u.pathname}`;
  } catch {
    return undefined;
  }
}
