import { createFileRoute } from '@tanstack/react-router';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withBaSession } from '@/lib/ba-session';
import {
  detectIdentityImageType,
  IDENTITY_IMAGE_MAX_BYTES,
  identityImageContentType,
  readImageBody,
} from '@/lib/image-upload';
import { putIdentityImage } from '@/lib/r2';
import { updateWorkspaceLogo, workspaceAdminRole } from '@/lib/workspace-onboarding';
import { allMethods } from '@/server/next-shim';

const handler = withBaSession(async function workspaceLogoHandler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }
  const organizationId = req.query?.organizationId;
  if (typeof organizationId !== 'string' || !organizationId) {
    return jsonError(res, {
      code: 'invalid_input',
      message: 'organizationId is required.',
      httpStatus: 422,
      detail: { field: 'organizationId' },
    });
  }
  const role = await workspaceAdminRole(req.user.baUserId, organizationId);
  if (!role) {
    return jsonError(res, {
      code: 'workspace_admin_required',
      message: 'Workspace owner or admin access is required.',
      httpStatus: 403,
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
      message: `Workspace logos must be no larger than ${IDENTITY_IMAGE_MAX_BYTES / 1024 / 1024} MB.`,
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
    kind: 'workspaces',
    id: organizationId,
    contentType,
    body,
  });
  const workspace = await updateWorkspaceLogo(req.user.baUserId, organizationId, uploaded.url);
  if (!workspace) {
    return jsonError(res, {
      code: 'workspace_admin_required',
      message: 'Workspace owner or admin access is required.',
      httpStatus: 403,
    });
  }

  req.org = { orgId: organizationId, siteConstraint: null, source: 'session' };
  void logAudit({
    user: req.user,
    req,
    action: 'org.logo_uploaded',
    targetType: 'organization',
    targetId: organizationId,
    metadata: {
      storage_key: uploaded.storageKey,
      content_type: contentType,
      bytes: body.length,
    },
  });
  return res.status(200).json({ workspace });
});

export const Route = createFileRoute('/api/auth/workspace/logo')({
  server: { handlers: allMethods(handler, { maxBodyBytes: 2097152 }) },
});
