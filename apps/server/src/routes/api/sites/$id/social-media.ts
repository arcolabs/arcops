import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createFileRoute } from '@tanstack/react-router';
import formidable from 'formidable';
import { ApiError, jsonError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import type { NextApiRequest } from '@/lib/http-types';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { putSocialMedia } from '@/lib/r2';
import {
  SOCIAL_MEDIA_ABSOLUTE_MAX_BYTES,
  SocialMediaValidationError,
  validateSocialMediaHeader,
} from '@/lib/social/media-upload';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

// 132 MiB cap at the transport shim so 128 MB MP4 + multipart framing streams to disk validation.
const MAX_UPLOAD_BODY_BYTES = 132 * 1024 * 1024;
const HEADER_SNIFF_BYTES = 16;

function collectFilePaths(files: formidable.Files | undefined, target: Set<string>): void {
  if (!files) return;
  for (const entry of Object.values(files)) {
    const list = Array.isArray(entry) ? entry : entry ? [entry] : [];
    for (const file of list) {
      if (file?.filepath) target.add(file.filepath);
    }
  }
}

function isFormidableTooLarge(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; httpCode?: unknown };
  return candidate.code === 1009 || candidate.code === 1016 || candidate.httpCode === 413;
}

function readFileHeaderBytes(filepath: string, length: number): Buffer {
  const fd = fs.openSync(filepath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

async function parseMultipartToTempFile(req: NextApiRequest): Promise<{
  filepath: string;
  size: number;
  contentType: string | null;
  cleanup: () => void;
}> {
  const tempFiles = new Set<string>();
  const form = formidable({
    maxFileSize: SOCIAL_MEDIA_ABSOLUTE_MAX_BYTES,
    maxTotalFileSize: SOCIAL_MEDIA_ABSOLUTE_MAX_BYTES,
    multiples: false,
  });
  form.on('fileBegin', (_name, file) => {
    if (file?.filepath) tempFiles.add(file.filepath);
  });

  const cleanup = () => {
    for (const fp of tempFiles) {
      try {
        fs.unlinkSync(fp);
      } catch {
        // Best-effort cleanup of temp upload file
      }
    }
  };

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
    const [, files] = await new Promise<[formidable.Fields, formidable.Files]>(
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

    const fileEntry = files.file;
    const picked = Array.isArray(fileEntry) ? fileEntry[0] : fileEntry;
    if (!picked?.filepath) {
      throw new ApiError({
        code: 'social_media_file_missing',
        httpStatus: 422,
        message: 'Expected multipart form-data with a file field named "file".',
      });
    }
    const stat = fs.statSync(picked.filepath);
    return {
      filepath: picked.filepath,
      size: stat.size,
      contentType: picked.mimetype ?? null,
      cleanup,
    };
  } catch (err) {
    cleanup();
    if (err instanceof ApiError) throw err;
    if (isFormidableTooLarge(err)) {
      throw new ApiError({
        code: 'social_media_too_large',
        httpStatus: 413,
        message: 'Media upload exceeds the 128 MB maximum size.',
      });
    }
    throw new ApiError({
      code: 'social_media_parse_failed',
      httpStatus: 400,
      message: 'Could not parse multipart media upload.',
    });
  }
}

async function streamRawBinaryToTempFile(req: NextApiRequest): Promise<{
  filepath: string;
  size: number;
  cleanup: () => void;
}> {
  const filepath = path.join(os.tmpdir(), `arcops-social-upload-${crypto.randomUUID()}`);
  const cleanup = () => {
    try {
      fs.unlinkSync(filepath);
    } catch {
      // Best-effort cleanup of temp upload file
    }
  };
  let total = 0;
  const limitTransform = new Transform({
    transform(chunk, _encoding, callback) {
      const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      total += len;
      if (total > SOCIAL_MEDIA_ABSOLUTE_MAX_BYTES) {
        callback(
          new ApiError({
            code: 'social_media_too_large',
            httpStatus: 413,
            message: 'Media upload exceeds the 128 MB maximum size.',
          }),
        );
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      req,
      limitTransform,
      fs.createWriteStream(filepath, { flags: 'wx', mode: 0o600 }),
    );
    return { filepath, size: total, cleanup };
  } catch (err) {
    cleanup();
    if (err instanceof ApiError) throw err;
    if ((err as { status?: number } | null)?.status === 413) {
      throw new ApiError({
        code: 'social_media_too_large',
        httpStatus: 413,
        message: 'Media upload exceeds the 128 MB maximum size.',
      });
    }
    throw new ApiError({
      code: 'social_media_parse_failed',
      httpStatus: 400,
      message: 'Could not read uploaded media body.',
    });
  }
}

const innerHandler = withApiErrorBoundary(
  async function socialMediaUploadHandler(req: any, res: any) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return jsonError(res, {
        code: 'method_not_allowed',
        message: 'Method not allowed. POST is required.',
        httpStatus: 405,
      });
    }

    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: 'Site id must be a positive integer.',
        httpStatus: 422,
      });
    }

    let orgId: string | undefined;
    await withTenant(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      orgId = tdb.orgId;
    });
    if (!orgId) return;

    if (!req.apiKey && !(await requireCurrentOrgAdminActor(req))) {
      return workspaceAdminRequired(res);
    }

    let tempUpload: { filepath: string; size: number; cleanup: () => void };
    let declaredContentType: string | null;
    try {
      const ct = String(req.headers['content-type'] ?? '');
      if (ct.toLowerCase().includes('multipart/form-data')) {
        const parsed = await parseMultipartToTempFile(req);
        tempUpload = parsed;
        declaredContentType = parsed.contentType;
      } else {
        tempUpload = await streamRawBinaryToTempFile(req);
        declaredContentType = ct || null;
      }
    } catch (err) {
      if (err instanceof ApiError) return sendApiError(res, err);
      return jsonError(res, {
        code: 'social_media_parse_failed',
        message: 'Could not read uploaded media body.',
        httpStatus: 400,
      });
    }

    try {
      const headBuf = readFileHeaderBytes(tempUpload.filepath, HEADER_SNIFF_BYTES);
      let validated;
      try {
        validated = validateSocialMediaHeader(headBuf, tempUpload.size, declaredContentType);
      } catch (err) {
        if (err instanceof SocialMediaValidationError) {
          return jsonError(res, {
            code: err.code,
            message: err.message,
            httpStatus: err.httpStatus,
          });
        }
        throw err;
      }

      const uploaded = await putSocialMedia({
        siteId,
        contentType: validated.contentType,
        ext: validated.ext,
        body: fs.createReadStream(tempUpload.filepath),
        contentLength: validated.bytes,
      });

      return res.status(201).json({
        url: uploaded.url,
        key: uploaded.key,
        contentType: validated.contentType,
        bytes: validated.bytes,
        mediaKind: validated.mediaKind,
      });
    } finally {
      tempUpload.cleanup();
    }
  },
  {
    fallbackCode: 'internal',
    logLabel: 'social media upload',
    logContext: (req) => ({ site: req.query.id }),
  },
);

export const routeHandler = withAuthOrToken(innerHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/sites/$id/social-media')({
  server: {
    handlers: allMethods(routeHandler, {
      maxBodyBytes: MAX_UPLOAD_BODY_BYTES,
      streamBody: true,
    }),
  },
});
