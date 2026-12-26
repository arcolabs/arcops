import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import {
  getSiteInboxBlocklist,
  normalizeBlockPattern,
  updateSiteInboxBlocklist,
} from '@/lib/inbox-blocklist';
import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

// Tolerant schema so bodyless cross-tenant probes hit the 404 tenant bind first.
const blocklistActionSchema = z
  .object({
    action: z.enum(['block', 'unblock']).optional(),
    pattern: z.string().max(254).optional(),
    markExistingSpam: z.boolean().optional(),
  })
  .strict();

export const routeHandler = defineSiteRoute(
  {
    GET: {
      scope: 'read',
      handler: async ({ res, siteId, tdb }) => {
        await tdb.assertSiteInOrg(siteId);
        const blocklist = await getSiteInboxBlocklist(siteId);
        return res.status(200).json({ blocklist });
      },
    },
    POST: {
      scope: 'write',
      admin: true,
      body: blocklistActionSchema,
      invalidBodyCode: 'invalid_blocklist_action',
      handler: async ({ req, res, siteId, tdb, body }) => {
        await tdb.assertSiteInOrg(siteId);
        if (!body.action || !body.pattern) {
          return jsonError(res, {
            code: 'invalid_blocklist_action',
            message:
              'Both action ("block" or "unblock") and pattern (email or @domain) are required.',
            httpStatus: 422,
          });
        }
        const normalized = normalizeBlockPattern(body.pattern);
        if (!normalized) {
          return jsonError(res, {
            code: 'invalid_blocklist_pattern',
            message: 'Pattern must be a valid email address or @domain.com.',
            httpStatus: 422,
          });
        }
        const result = await updateSiteInboxBlocklist({
          siteId,
          action: body.action,
          pattern: normalized,
          markExistingSpam: body.markExistingSpam ?? true,
        });
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: body.action === 'block' ? 'inbox.sender_blocked' : 'inbox.sender_unblocked',
          targetType: 'site',
          targetId: String(siteId),
          metadata: { pattern: normalized, markedSpamCount: result.markedSpamCount },
        });
        return res.status(200).json(result);
      },
    },
  },
  { wrapper: 'authOrToken' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/blocklist')({
  server: { handlers: allMethods(routeHandler) },
});
