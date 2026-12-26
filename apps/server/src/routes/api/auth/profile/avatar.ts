import { createFileRoute } from '@tanstack/react-router';
import { eq } from 'drizzle-orm';

import { user } from '@/db/schema';
import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withBaSession } from '@/lib/ba-session';
import { systemDb } from '@/lib/db/tenant';
import {
  detectIdentityImageType,
  IDENTITY_IMAGE_MAX_BYTES,
  identityImageContentType,
  readImageBody,
} from '@/lib/image-upload';
import { putIdentityImage } from '@/lib/r2';
import { allMethods } from '@/server/next-shim';

const handler = withBaSession(async function avatarHandler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }

  const declaredContentType = identityImageContentType(req);
  if (!declaredContentType) {
    return jsonError(res, {
      code: 'unsupported_media_type',
      message: 'Use a PNG, JPEG, or WebP image.',
      httpStatus: 415,
    });
  }

  let body: Buffer;
  try {
    body = await readImageBody(req);
  } catch {
    return jsonError(res, {
      code: 'payload_too_large',
      message: `Profile images must be no larger than ${IDENTITY_IMAGE_MAX_BYTES / 1024 / 1024} MB.`,
      httpStatus: 413,
    });
  }
  if (body.length === 0) {
    return jsonError(res, {
      code: 'empty_body',
      message: 'Choose an image to upload.',
      httpStatus: 400,
    });
  }
  const contentType = detectIdentityImageType(body);
  if (!contentType) {
    return jsonError(res, {
      code: 'invalid_image',
      message: 'The uploaded file is not a valid PNG, JPEG, or WebP image.',
      httpStatus: 422,
    });
  }

  const uploaded = await putIdentityImage({
    kind: 'users',
    id: req.user.baUserId,
    contentType,
    body,
  });
  const rows = await systemDb
    .update(user)
    .set({ image: uploaded.url })
    .where(eq(user.id, req.user.baUserId))
    .returning({ image: user.image });
  if (!rows[0]) {
    return jsonError(res, {
      code: 'profile_not_found',
      message: 'Account profile was not found.',
      httpStatus: 404,
    });
  }
  void logAudit({
    user: req.user,
    req,
    action: 'account.avatar_uploaded',
    targetType: 'user',
    targetId: req.user.baUserId,
    metadata: {
      storage_key: uploaded.storageKey,
      content_type: contentType,
      bytes: body.length,
    },
  });
  return res.status(200).json({ image: uploaded.url });
});

export const Route = createFileRoute('/api/auth/profile/avatar')({
  server: { handlers: allMethods(handler, { maxBodyBytes: 2097152 }) },
});
