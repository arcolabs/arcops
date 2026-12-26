import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { downloadAgentJobAttachment } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

function readHeader(headers: Record<string, unknown> | undefined, name: string): string {
  const raw = headers?.[name] ?? headers?.[name.toLowerCase()];
  if (Array.isArray(raw)) return String(raw[0] ?? '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

export function createAgentJobAttachmentHandler(
  deps: {
    db?: typeof systemDb;
    resolveOrg?: (
      req: any,
      res: any,
    ) => Promise<{ orgId: string; siteConstraint: number | null } | undefined>;
    downloadFn?: typeof downloadAgentJobAttachment;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const downloadFn = deps.downloadFn ?? downloadAgentJobAttachment;
  const resolveOrg =
    deps.resolveOrg ??
    (async (req: any, res: any) => {
      let info: { orgId: string; siteConstraint: number | null } | undefined;
      await withTenant(req, res, async (tdb) => {
        info = {
          orgId: tdb.orgId,
          siteConstraint: req.org?.siteConstraint ?? null,
        };
      });
      return info;
    });

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const jobUid = String(req.query?.jobUid ?? req.params?.jobUid ?? '').trim();
    const attachmentId = String(req.query?.attachmentId ?? req.params?.attachmentId ?? '').trim();
    if (!jobUid || !attachmentId) {
      return badRequest(res, {
        code: 'invalid_attachment_id',
        message: 'Invalid job uid or attachment id.',
      });
    }

    const orgInfo = await resolveOrg(req, res);
    if (!orgInfo) return;

    const headers = req.headers as Record<string, unknown> | undefined;
    const runtimeUid = readHeader(headers, 'x-arcops-runtime-uid');
    const leaseToken = readHeader(headers, 'x-arcops-lease-token');
    if (!runtimeUid || !leaseToken) {
      return badRequest(res, {
        code: 'missing_lease_headers',
        message: 'x-arcops-runtime-uid and x-arcops-lease-token headers are required.',
      });
    }

    const result = await downloadFn(db, {
      orgId: orgInfo.orgId,
      jobUid,
      attachmentId,
      runtimeUid,
      leaseToken,
      siteConstraint: orgInfo.siteConstraint,
      siteConstraints: req.org?.siteConstraints ?? null,
      apiKeyCreatedByUserId: req.apiKey?.createdByUserId ?? null,
    });

    const sanitized = result.filename.replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      '\uFFFD',
    );
    const asciiFallback = sanitized.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(sanitized).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );

    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', String(result.bytes.length));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(result.bytes);
  });
}

export const handler = createAgentJobAttachmentHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'agent_runtime',
  allowSiteConstrainedWithoutSiteParam: true,
});

export const Route = createFileRoute('/api/agent/jobs/$jobUid/attachments/$attachmentId')({
  server: { handlers: allMethods(routeHandler) },
});
