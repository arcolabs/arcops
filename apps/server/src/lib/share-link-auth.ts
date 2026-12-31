import {
  isShareLinkExpired,
  type ResolvedShareLink,
  type ShareableAnalyticsSection,
} from './db/site-share-links';
import { InvalidAuthPathnameError, normalizeAuthPathname } from './resolve-api-key';

const SECTION_PATH_PATTERNS: ReadonlyArray<{
  sections: readonly ShareableAnalyticsSection[];
  pattern: RegExp;
}> = [
  // Traffic & Audience
  { sections: ['traffic'], pattern: /^\/api\/analytics\/\d+\/overview$/ },
  { sections: ['traffic'], pattern: /^\/api\/analytics\/\d+\/realtime$/ },
  { sections: ['traffic'], pattern: /^\/api\/analytics\/\d+\/recent-visitors$/ },
  { sections: ['traffic'], pattern: /^\/api\/analytics\/\d+\/visitor-journey$/ },
  { sections: ['traffic'], pattern: /^\/api\/analytics\/\d+\/flow$/ },
  { sections: ['traffic'], pattern: /^\/api\/sites\/\d+\/analytics\/traffic$/ },

  // Search Console & Bing Webmaster
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/gsc\/data$/ },
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/gsc\/sitemaps$/ },
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/gsc\/keyword$/ },
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/gsc\/page-queries$/ },
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/bing\/data$/ },
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/bing\/doctor$/ },
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/yandex\/data$/ },
  { sections: ['search'], pattern: /^\/api\/sites\/\d+\/yandex\/doctor$/ },

  // Authority (Backlinks, Referring Domains & Placements)
  { sections: ['authority'], pattern: /^\/api\/sites\/\d+\/authority\/snapshots$/ },
  { sections: ['authority'], pattern: /^\/api\/sites\/\d+\/authority\/placements$/ },

  // SEO & Technical Audit
  { sections: ['audit'], pattern: /^\/api\/sites\/\d+\/seo-audit$/ },

  // UTM Campaigns
  { sections: ['campaigns'], pattern: /^\/api\/sites\/\d+\/campaigns$/ },
  { sections: ['campaigns'], pattern: /^\/api\/sites\/\d+\/campaigns\/unknown$/ },

  // Conversion Funnels
  { sections: ['funnels'], pattern: /^\/api\/sites\/\d+\/funnels$/ },
  { sections: ['funnels'], pattern: /^\/api\/sites\/\d+\/funnels\/\d+$/ },

  // Revenue & Attribution
  { sections: ['revenue'], pattern: /^\/api\/sites\/\d+\/analytics\/revenue$/ },
  { sections: ['revenue'], pattern: /^\/api\/analytics\/\d+\/revenue$/ },
  { sections: ['revenue'], pattern: /^\/api\/analytics\/\d+\/revenue-journey$/ },
  { sections: ['revenue'], pattern: /^\/api\/analytics\/\d+\/attribution-health$/ },
];

export function extractShareTokenHeader(req: {
  headers?: Record<string, string | string[] | undefined>;
}): string | null {
  const raw = req.headers?.['x-arcops-share-token'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractRequestPathname(req: { url?: string }): string {
  const raw = typeof req.url === 'string' && req.url ? req.url : '/';
  return normalizeAuthPathname(raw).replace(/\/+$/, '') || '/';
}

export function requiredSectionsForSharePath(
  pathname: string,
): readonly ShareableAnalyticsSection[] | null {
  let normalized: string;
  try {
    normalized = normalizeAuthPathname(pathname).replace(/\/+$/, '') || '/';
  } catch {
    return null;
  }
  for (const entry of SECTION_PATH_PATTERNS) {
    if (entry.pattern.test(normalized)) {
      return entry.sections;
    }
  }
  return null;
}

export function requiredSectionForSharePath(pathname: string): ShareableAnalyticsSection | null {
  const sections = requiredSectionsForSharePath(pathname);
  return sections?.[0] ?? null;
}

export async function authorizeShareTokenRequest(
  req: any,
  requestedSiteId: number | null,
  deps?: { resolve?: (token: string) => Promise<ResolvedShareLink | null> },
): Promise<
  | { ok: true; resolved: ResolvedShareLink }
  | { ok: false; httpStatus: number; code: string; message: string }
> {
  if (req.method !== 'GET') {
    return {
      ok: false,
      httpStatus: 403,
      code: 'share_link_read_only',
      message: 'Shared report links are strictly read-only.',
    };
  }

  const token = extractShareTokenHeader(req);
  if (!token) {
    return {
      ok: false,
      httpStatus: 401,
      code: 'unauthorized',
      message: 'Missing share token.',
    };
  }

  const resolve = deps?.resolve ?? (await import('./db/tenant')).resolvePublicShareLink;
  const resolved = await resolve(token);
  if (!resolved || isShareLinkExpired(resolved.link)) {
    return {
      ok: false,
      httpStatus: 404,
      code: 'share_link_not_found',
      message: 'Shared report link is invalid, expired, or has been revoked.',
    };
  }

  const allowedSiteIds = new Set<number>([
    resolved.siteId,
    ...(resolved.sites?.map((site) => site.id) ?? []),
  ]);
  if (requestedSiteId == null || !allowedSiteIds.has(requestedSiteId)) {
    return {
      ok: false,
      httpStatus: 404,
      code: 'site_not_found',
      message: 'Site not found.',
    };
  }

  let pathname: string;
  try {
    pathname = extractRequestPathname(req);
  } catch (err) {
    if (err instanceof InvalidAuthPathnameError) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'bad_request',
        message: err.message,
      };
    }
    throw err;
  }
  const allowedSections = requiredSectionsForSharePath(pathname);
  if (!allowedSections || !allowedSections.some((sec) => resolved.link.sections.includes(sec))) {
    return {
      ok: false,
      httpStatus: 403,
      code: 'share_link_section_forbidden',
      message: 'This section is not included in the shared report link.',
    };
  }

  return { ok: true, resolved };
}
