import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { ServerEventsError } from '@/lib/db/server-events';
import { isMaintenance } from '@/lib/maintenance-mode';
import { rateLimit } from '@/lib/rate-limit';
import {
  SERVER_EVENTS_MAX_BODY_BYTES,
  parseServerEventsRequest,
} from '@/lib/server-events/contracts';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// POST /api/sites/:id/events - token-authenticated server events.
//
// The server-to-server counterpart of the browser tracker's /api/collect
// events: a product's backend records conversion facts (pack_purchased,
// subscription_started, ...) after fulfilment. It is deliberately NOT under
// /api/collect's browser contract (Origin allowlist, 60/min per IP): the
// bearer key authenticates the caller, withAuthOrToken binds it to the site's
// org (and to the key's single-site constraint), and a per-key budget below
// bounds it. Revenue never flows through here; Stripe revenue is synced
// separately and payments/ingest owns non-Stripe revenue rows.

export const SERVER_EVENTS_RATE_WINDOW_MS = 60_000;

export function serverEventsRateLimitPerMin(): number {
  const raw = process.env.SERVER_EVENTS_RATE_LIMIT_PER_MIN;
  if (raw === undefined || raw === '') return 120;
  return Math.max(0, Math.floor(Number(raw)) || 0);
}

function positiveSiteId(raw: unknown): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function serverEventsHandler(req: any, res: any) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  const siteId = positiveSiteId(req.query.id);
  if (siteId == null) {
    return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
  }

  // Server credential only: a browser session must use the tracker.
  if (!req.apiKey) {
    return jsonError(res, {
      code: 'api_key_required',
      message: 'Server events require an API key (Authorization: Bearer ...).',
      httpStatus: 403,
    });
  }

  if (isMaintenance()) {
    return jsonError(res, {
      code: 'maintenance',
      message: 'Service is in maintenance.',
      httpStatus: 503,
    });
  }

  // Per-key, per-site request budget on top of the per-org API limit applied
  // by withAuthOrToken. Counted after authentication, so invalid keys cannot
  // allocate buckets.
  const limit = serverEventsRateLimitPerMin();
  if (limit > 0) {
    const rl = rateLimit(`server-events:key:${req.apiKey.source}:${req.apiKey.id}:site:${siteId}`, {
      limit,
      windowMs: SERVER_EVENTS_RATE_WINDOW_MS,
    });
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(rl.resetMs / 1000))));
      return jsonError(res, {
        code: 'rate_limit_exceeded',
        message: 'Server events rate limit exceeded.',
        httpStatus: 429,
        detail: { limit, windowMs: SERVER_EVENTS_RATE_WINDOW_MS, resetMs: rl.resetMs },
      });
    }
  }

  return withTenant(req, res, async (tdb) => {
    // Ownership before body inspection: a cross-tenant probe always sees 404.
    await tdb.assertSiteInOrg(siteId);

    const parsed = parseServerEventsRequest(req.body);
    if (!parsed.ok) {
      return jsonError(res, {
        code: parsed.code,
        message: parsed.message,
        detail: { field: parsed.field },
        httpStatus: 422,
      });
    }

    try {
      const result = await tdb.ingestServerEvents(siteId, parsed.events, {
        apiKeyId: req.apiKey.id ?? null,
      });
      if (result.created > 0) {
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: 'events.server_ingested',
          targetType: 'site',
          targetId: siteId,
          metadata: {
            created: result.created,
            duplicates: result.duplicates,
            names: [
              ...new Set(result.results.filter((r) => r.status === 'created').map((r) => r.name)),
            ],
          },
        });
      }
      return res.status(200).json({
        ok: true,
        created: result.created,
        duplicates: result.duplicates,
        results: result.results,
      });
    } catch (err) {
      if (err instanceof ServerEventsError) {
        return jsonError(res, {
          code: err.code,
          message: err.message,
          detail: err.detail,
          httpStatus: err.httpStatus,
        });
      }
      throw err;
    }
  });
}

export const routeHandler = withAuthOrToken(serverEventsHandler, { requiredScope: 'write' });

export const Route = createFileRoute('/api/sites/$id/events/')({
  server: {
    handlers: allMethods(routeHandler, { maxBodyBytes: SERVER_EVENTS_MAX_BODY_BYTES }),
  },
});
