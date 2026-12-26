import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import crypto from 'crypto';
import { db } from '@/lib/db';
import { sessions, pageViews, events, dailyStats, visitorEmails } from '@/db/schema';
import { sql } from 'drizzle-orm';
import { jsonError } from '@/lib/api-error';
import { browserIdentitySchema, identityUpsertSchema } from '@/lib/growth/contracts';
import { resolveEventIdentity, upsertProductIdentity } from '@/lib/growth/identity';
import { rateLimit, getClientIp } from '@/lib/rate-limit';
import { parseAllowedOrigins, isOriginAllowed, originFromReferer } from '@/lib/origin';
import { sanitizeReferrer } from '@/lib/referrer-filter';
import { isMaintenance } from '@/lib/maintenance-mode';
import { isAutomatedCollectTraffic } from '@/lib/collect-bot-filter';
import { createRequire } from 'node:module';
import { utcDayKey } from '@/lib/utc-day';
const require = createRequire(import.meta.url);
const UAParser = require('ua-parser-js');

function setCors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Origin');
}

function singleHeader(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Verifies a server-to-server analytics proxy using a shared secret in
 * `X-Arcops-Proxy-Secret` compared in constant time via SHA-256 digests.
 */
function isTrustedCollectProxy(req: any): boolean {
  const expected = process.env.ARCOPS_COLLECT_PROXY_SECRET?.trim();
  const provided = singleHeader(req.headers['x-arcops-proxy-secret']);
  if (!expected || !provided) return false;
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  const providedDigest = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

/**
 * Uses the forwarded visitor IP from a verified proxy so visitors do not
 * share a single rate-limit bucket keyed by the proxy host's IP.
 */
function resolveCollectClientIp(req: any, trustedProxy: boolean): string {
  if (trustedProxy) {
    const raw = singleHeader(req.headers['x-arcops-client-ip']);
    const first = raw?.split(',')[0]?.trim() ?? '';
    if (first.length > 0 && first.length <= 64 && /^[0-9a-fA-F:.]+$/.test(first)) {
      return first;
    }
  }
  return getClientIp(req);
}

/**
 * Resolves geo headers from an authenticated first-party proxy when present.
 * Never falls back to `cf-ip*` on trusted proxy requests because Cloudflare
 * populates those from the proxy server's own IP rather than the visitor's.
 */
function resolveCollectGeo(
  req: any,
  trustedProxy: boolean,
): { country: string | null; city: string | null; continent: string | null } {
  if (!trustedProxy) {
    return {
      country: req.headers['cf-ipcountry'] || null,
      city: req.headers['cf-ipcity'] || null,
      continent: req.headers['cf-ipcontinent'] || null,
    };
  }
  const rawCountry = singleHeader(req.headers['x-arcops-client-country'])?.toUpperCase() ?? '';
  const country =
    /^[A-Z]{2}$/.test(rawCountry) && rawCountry !== 'XX' && rawCountry !== 'T1' ? rawCountry : null;

  const rawCity = singleHeader(req.headers['x-arcops-client-city']);
  const city = rawCity ? rawCity.slice(0, 100) : null;

  const rawContinent = singleHeader(req.headers['x-arcops-client-continent'])?.toUpperCase() ?? '';
  const continent = /^[A-Z]{2}$/.test(rawContinent) ? rawContinent : null;

  return { country, city, continent };
}

// Exported (not just bound into allMethods) so src/routes/api/collect.test.ts
// can drive the handler directly with a fake req/res.
export const routeHandler = async function handler(req, res) {
  const requestOrigin = req.headers.origin || originFromReferer(req.headers.referer);

  if (req.method === 'OPTIONS') {
    setCors(res, requestOrigin);
    return res.status(204).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).end();
  }
  if (isMaintenance()) {
    setCors(res, requestOrigin);
    return res.status(204).end();
  }

  try {
    const data = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

    if (!data.site_id || !data.visitor_id || !data.session_id || !data.type) {
      return res.status(400).end();
    }

    const trustedProxy = isTrustedCollectProxy(req);
    const ip = resolveCollectClientIp(req, trustedProxy);
    const limit = rateLimit(`collect:${ip}:${data.site_id}`, {
      limit: 60,
      windowMs: 60_000,
    });
    if (!limit.allowed) {
      setCors(res, requestOrigin);
      res.setHeader('Retry-After', Math.ceil(limit.resetMs / 1000));
      return res.status(429).end();
    }

    const [site] = await db.execute(
      sql`SELECT id, domain, allowed_origins FROM sites WHERE id = ${data.site_id}`,
    );
    if (!site) {
      return res.status(404).end();
    }

    const allowedList =
      parseAllowedOrigins(site.allowed_origins) ??
      (site.domain ? [`https://${site.domain}`, `https://www.${site.domain}`] : null);
    if (!isOriginAllowed(allowedList, requestOrigin)) {
      // Structured envelope (KEH-192): a bare 403 with an empty body gave an
      // external dev integrating the snippet zero signal when they curled
      // without a matching Origin. The anti-abuse check itself is unchanged -
      // same status, same condition; only the body gains the standard
      // { error: { code, message } } contract.
      return jsonError(res, {
        code: 'origin_not_allowed',
        message: 'collect requires a browser Origin matching the site domain',
        httpStatus: 403,
      });
    }

    setCors(res, requestOrigin);

    const rawUa = String(req.headers['user-agent'] || '');
    const ua = new UAParser(req.headers['user-agent']);
    const browser = ua.getBrowser();
    const os = ua.getOS();
    const device = ua.getDevice();

    if (isAutomatedCollectTraffic({ rawUa, data, browser, os, device })) {
      return res.status(200).end();
    }

    const { country, city, continent } = resolveCollectGeo(req, trustedProxy);

    const { referrer: cleanReferrer, referrerDomain } = sanitizeReferrer(data.referrer, {
      domain: site.domain as string | null | undefined,
      allowedOrigins: allowedList,
    });

    const deviceType =
      device.type ||
      (data.screen_width < 768 ? 'mobile' : data.screen_width < 1024 ? 'tablet' : 'desktop');

    // Identify is pure identity binding — no page_count bump, no session row
    // created, no daily_stats touch. Handle it before the session upsert so
    // we don't pollute engagement metrics with auth-check pings from the
    // product.
    if (data.type === 'identify') {
      if (data.user != null) {
        const parsed = browserIdentitySchema.safeParse({
          user: data.user,
          account: data.account,
        });
        if (!parsed.success) {
          return jsonError(res, {
            code: 'invalid_identity',
            message: parsed.error.issues[0]?.message ?? 'Invalid identity payload.',
            httpStatus: 400,
          });
        }
        await db.transaction(async (tx) => {
          await upsertProductIdentity(
            tx,
            data.site_id,
            {
              ...parsed.data,
              visitor_id: data.visitor_id,
              session_id: data.session_id,
            },
            { trusted: false, allowStripeLink: false },
          );
        });
        return res.status(200).end();
      }

      // Historical identify(email, traits) compatibility. Email alone is not
      // promoted to a product user ID; it remains the legacy attribution link.
      const emailRaw = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
      if (!emailRaw || emailRaw.indexOf('@') < 1 || emailRaw.length > 254) {
        return res.status(400).end();
      }
      const emailHash = crypto.createHash('sha256').update(emailRaw).digest('hex');
      await db
        .insert(visitorEmails)
        .values({
          siteId: data.site_id,
          visitorId: data.visitor_id,
          email: emailRaw,
          emailHash,
        })
        .onConflictDoUpdate({
          target: [visitorEmails.siteId, visitorEmails.visitorId, visitorEmails.email],
          set: { lastSeenAt: sql`now()` },
        });
      return res.status(200).end();
    }

    // Live presence heartbeat + single-page duration capture — refreshes an
    // existing session's last_activity and duration without creating a session,
    // bumping page_count, clearing is_bounce, or touching daily_stats.
    if (data.type === 'ping') {
      await db
        .update(sessions)
        .set({
          lastActivity: sql`now()`,
          duration: sql`EXTRACT(EPOCH FROM (now() - ${sessions.startedAt}))::integer`,
        })
        .where(sql`${sessions.id} = ${data.session_id} AND ${sessions.siteId} = ${data.site_id}`);
      return res.status(200).end();
    }

    if (data.type !== 'pageview' && data.type !== 'event') {
      return res.status(400).end();
    }

    // Atomic upsert: a SELECT-then-INSERT/UPDATE split has a TOCTOU window
    // where two concurrent hits with the same session_id both see "no row"
    // and both INSERT, violating the PK. RETURNING (xmax = 0) tells us
    // whether we inserted (true) or updated (false) so the daily_stats
    // session/visitor counters below only bump on a genuinely new session.
    const sessionRows = await db
      .insert(sessions)
      .values({
        id: data.session_id,
        siteId: data.site_id,
        visitorId: data.visitor_id,
        entryPage: data.pathname,
        exitPage: data.pathname,
        referrer: cleanReferrer,
        referrerDomain,
        utmSource: data.utm_source || null,
        utmMedium: data.utm_medium || null,
        utmCampaign: data.utm_campaign || null,
        utmTerm: data.utm_term || null,
        utmContent: data.utm_content || null,
        country,
        city,
        continent,
        browser: browser.name || null,
        browserVersion: browser.version || null,
        os: os.name || null,
        osVersion: os.version || null,
        deviceType,
        screenWidth: data.screen_width || null,
        screenHeight: data.screen_height || null,
      })
      .onConflictDoUpdate({
        target: sessions.id,
        set: {
          exitPage: sql`excluded.exit_page`,
          lastActivity: sql`now()`,
          pageCount: sql`${sessions.pageCount} + 1`,
          isBounce: false,
          duration: sql`EXTRACT(EPOCH FROM (now() - ${sessions.startedAt}))::integer`,
          utmSource: sql`CASE WHEN (${sessions.utmSource} IS NULL AND ${sessions.utmMedium} IS NULL AND ${sessions.utmCampaign} IS NULL) THEN excluded.utm_source ELSE ${sessions.utmSource} END`,
          utmMedium: sql`CASE WHEN (${sessions.utmSource} IS NULL AND ${sessions.utmMedium} IS NULL AND ${sessions.utmCampaign} IS NULL) THEN excluded.utm_medium ELSE ${sessions.utmMedium} END`,
          utmCampaign: sql`CASE WHEN (${sessions.utmSource} IS NULL AND ${sessions.utmMedium} IS NULL AND ${sessions.utmCampaign} IS NULL) THEN excluded.utm_campaign ELSE ${sessions.utmCampaign} END`,
          utmTerm: sql`CASE WHEN (${sessions.utmSource} IS NULL AND ${sessions.utmMedium} IS NULL AND ${sessions.utmCampaign} IS NULL) THEN excluded.utm_term ELSE ${sessions.utmTerm} END`,
          utmContent: sql`CASE WHEN (${sessions.utmSource} IS NULL AND ${sessions.utmMedium} IS NULL AND ${sessions.utmCampaign} IS NULL) THEN excluded.utm_content ELSE ${sessions.utmContent} END`,
        },
        setWhere: sql`${sessions.siteId} = excluded.site_id AND ${sessions.visitorId} = excluded.visitor_id`,
      })
      .returning({ isNewSession: sql<boolean>`(xmax = 0)` });
    if (sessionRows.length === 0) {
      return jsonError(res, {
        code: 'session_conflict',
        message: 'Session belongs to a different site or visitor.',
        httpStatus: 409,
      });
    }
    const [{ isNewSession }] = sessionRows;

    if (data.type === 'pageview') {
      let querystring: string | null = null;
      try {
        querystring = new URL(data.url).search || null;
      } catch {
        // invalid URL
      }

      const today = utcDayKey(new Date());
      // One transaction so a mid-sequence failure can't leave daily_stats counts
      // inconsistent with the raw page_views (insert pageview → bump page_views
      // → bump sessions/visitors must be all-or-nothing).
      await db.transaction(async (tx) => {
        await tx.insert(pageViews).values({
          siteId: data.site_id,
          sessionId: data.session_id,
          visitorId: data.visitor_id,
          pathname: data.pathname,
          hostname: data.hostname || null,
          querystring,
          referrer: cleanReferrer,
        });

        await tx.execute(sql`
          INSERT INTO daily_stats (site_id, date, page_views, sessions, visitors)
          VALUES (${data.site_id}, ${today}, 1, 0, 0)
          ON CONFLICT (site_id, date) DO UPDATE SET page_views = daily_stats.page_views + 1
        `);

        if (isNewSession) {
          // Day-bounded range instead of started_at::date so the
          // idx_sessions_site_visitor_started index stays usable (a function on
          // the indexed column would force a scan). Same server-tz day semantics.
          const [visitorToday] = await tx.execute(sql`
            SELECT 1 FROM sessions
            WHERE site_id = ${data.site_id}
              AND visitor_id = ${data.visitor_id}
              AND started_at >= ${today}::date
              AND started_at < ${today}::date + interval '1 day'
              AND id != ${data.session_id}
            LIMIT 1
          `);

          await tx.execute(sql`
            UPDATE daily_stats SET
              sessions = sessions + 1,
              visitors = visitors + ${visitorToday ? 0 : 1}
            WHERE site_id = ${data.site_id} AND date = ${today}
          `);
        }
      });
    } else if (data.type === 'event') {
      // Custom event from window.ts.track(name, props). Cap name + props
      // size so a misconfigured client can't flood the events table.
      const name = typeof data.name === 'string' ? data.name.slice(0, 200) : null;
      if (!name) {
        return res.status(400).end();
      }
      // props column is jsonb — parse the full payload or drop it.
      // Truncating first would hand JSON.parse a cut-off string and crash
      // the whole event; we'd rather keep the event and lose the metadata.
      let parsedProps: any = null;
      if (typeof data.props === 'string' && data.props.length > 0) {
        if (data.props.length <= 4000) {
          try {
            parsedProps = JSON.parse(data.props);
          } catch {
            parsedProps = null;
          }
        }
      }

      const explicitIdentity = identityUpsertSchema.safeParse({
        user: typeof data.user_id === 'string' ? { id: data.user_id } : undefined,
        account: typeof data.account_id === 'string' ? { id: data.account_id } : undefined,
        visitor_id: data.visitor_id,
        session_id: data.session_id,
      });
      if ((data.user_id || data.account_id) && !explicitIdentity.success) {
        return jsonError(res, {
          code: 'invalid_identity',
          message: explicitIdentity.error.issues[0]?.message ?? 'Invalid identity context.',
          httpStatus: 400,
        });
      }

      let productUserId: number | null = null;
      let productAccountId: number | null = null;
      if (
        explicitIdentity.success &&
        (explicitIdentity.data.user || explicitIdentity.data.account)
      ) {
        await db.transaction(async (tx) => {
          await upsertProductIdentity(tx, data.site_id, explicitIdentity.data, {
            trusted: false,
            allowStripeLink: false,
          });
          ({ productUserId, productAccountId } = await resolveEventIdentity(tx, data.site_id, {
            visitorId: data.visitor_id,
            userExternalId: explicitIdentity.data.user?.id,
            accountExternalId: explicitIdentity.data.account?.id,
          }));
        });
      } else {
        ({ productUserId, productAccountId } = await resolveEventIdentity(db, data.site_id, {
          visitorId: data.visitor_id,
        }));
      }

      await db.insert(events).values({
        siteId: data.site_id,
        sessionId: data.session_id,
        visitorId: data.visitor_id,
        productUserId,
        productAccountId,
        name,
        props: parsedProps,
        pathname: data.pathname || null,
      });
    }

    res.status(200).end();
  } catch (err) {
    console.error('Collection error:', err);
    res.status(500).end();
  }
};

export const Route = createFileRoute('/api/collect')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 4096 }) },
});
