import fs from 'node:fs';
import formidable from 'formidable';

import { ApiError } from '@/lib/api-error';
import type { NextApiRequest } from '@/lib/http-types';

export const MAX_ATTACH_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACH_COUNT = 10;
// 25 MiB cap for TanStack/next-shim buffering so 20 MB attachments + multipart
// framing pass through to formidable and route-level limit checks.
export const MAX_MULTIPART_BODY_BYTES = 26_214_400;

export type ParsedAttachment = {
  filename: string;
  contentType: string;
  content: Buffer;
};

export function firstFormField(raw: unknown): string {
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : '';
  return typeof raw === 'string' ? raw : '';
}

function collectFilePaths(files: formidable.Files | undefined, target: Set<string>): void {
  if (!files) return;
  for (const entry of Object.values(files)) {
    const list = Array.isArray(entry) ? entry : entry ? [entry] : [];
    for (const file of list) {
      if (file?.filepath) target.add(file.filepath);
    }
  }
}

function formidableErrorKind(err: unknown): 'too_large' | 'payload_too_large' | null {
  if (!err || typeof err !== 'object') return null;
  const candidate = err as { code?: unknown; httpCode?: unknown };
  // Formidable codes 1009 (biggerThanTotalMaxFileSize) and 1016 (biggerThanMaxFileSize).
  if (candidate.code === 1009 || candidate.code === 1016) return 'too_large';
  if (candidate.httpCode === 413) return 'payload_too_large';
  return null;
}

export async function parseInboxMultipart(req: NextApiRequest): Promise<{
  fields: formidable.Fields;
  attachments: ParsedAttachment[];
}> {
  const tempFiles = new Set<string>();
  const form = formidable({
    maxFileSize: MAX_ATTACH_BYTES,
    maxTotalFileSize: MAX_ATTACH_BYTES,
  });
  form.on('fileBegin', (_name, file) => {
    if (file?.filepath) tempFiles.add(file.filepath);
  });

  // Formidable's MultipartParser rejects with ERR_METHOD_NOT_IMPLEMENTED via
  // DummyParser when neither content-length nor transfer-encoding is present.
  const parseTarget =
    req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined
      ? new Proxy(req, {
          get(target, prop, receiver) {
            if (prop === 'headers') {
              return { ...target.headers, 'transfer-encoding': 'chunked' };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })
      : req;

  try {
    const [fields, files] = await new Promise<[formidable.Fields, formidable.Files]>(
      (resolve, reject) => {
        form.parse(parseTarget as NextApiRequest, (err, flds, fls) => {
          collectFilePaths(fls, tempFiles);
          if (err) {
            reject(err);
            return;
          }
          resolve([flds, fls]);
        });
      },
    );

    if (fields.attachments !== undefined) {
      throw new ApiError({
        code: 'attachments_invalid_part',
        httpStatus: 400,
        message: 'Each attachments part must include a file Content-Type header.',
      });
    }

    const rawFiles = files.attachments
      ? Array.isArray(files.attachments)
        ? files.attachments
        : [files.attachments]
      : [];
    const attachments: ParsedAttachment[] = rawFiles.map((f) => ({
      filename: f.originalFilename ?? f.newFilename ?? 'attachment',
      contentType: f.mimetype ?? 'application/octet-stream',
      content: fs.readFileSync(f.filepath),
    }));

    return { fields, attachments };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const kind = formidableErrorKind(err);
    if (kind === 'too_large') {
      throw new ApiError({
        code: 'attachments_too_large',
        httpStatus: 413,
        message: 'Attachments exceed the 20MB cap.',
      });
    }
    if (kind === 'payload_too_large') {
      throw new ApiError({
        code: 'payload_too_large',
        httpStatus: 413,
        message: 'Request payload is too large.',
      });
    }
    throw new ApiError({
      code: 'parse_failed',
      httpStatus: 400,
      message: 'Could not parse request body.',
      detail: { error: err instanceof Error ? err.message : String(err) },
    });
  } finally {
    for (const filepath of tempFiles) {
      try {
        fs.unlinkSync(filepath);
      } catch {
        // Ignore missing/already-removed temp files.
      }
    }
  }
}

export function assertAttachmentLimits(attachments: readonly ParsedAttachment[]): void {
  const totalAttachBytes = attachments.reduce((s, a) => s + a.content.length, 0);
  if (totalAttachBytes > MAX_ATTACH_BYTES) {
    throw new ApiError({
      code: 'attachments_too_large',
      httpStatus: 413,
      message: 'Attachments exceed the 20MB cap.',
    });
  }
  if (attachments.length > MAX_ATTACH_COUNT) {
    throw new ApiError({
      code: 'too_many_attachments',
      httpStatus: 413,
      message: 'Too many attachments (max 10).',
    });
  }
}
