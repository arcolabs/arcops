// Pre-router guard for the /api namespace.
//
// TanStack Router defaults to case-insensitive matching and percent-decodes
// path segments before route dispatch, so `/api/Sites/1/customers`,
// `/api/%73ites/1`, `/api/%53ites/1`, or `/api//sites/1` would otherwise match
// live handlers even if downstream path checks expect canonical `/api/sites/...`.
//
// Reject malformed encodings / path-smuggling characters with 400 `bad_request`
// and non-canonical /api or namespace segments with 404 `not_found` before
// `appFetch` runs, while preserving valid percent-encoded dynamic parameters
// (policy slugs, emails, etc.) in later segments.

export const KNOWN_API_NAMESPACES = new Set<string>([
  'actions',
  'agent',
  'analytics',
  'attention-records',
  'audit',
  'auth',
  'billing',
  'bing',
  'collect',
  'directories',
  'email',
  'event-deliveries',
  'events',
  'github',
  'gsc',
  'healthz',
  'identity',
  'inbox',
  'integrations',
  'invites',
  'managed-tools',
  'mcp',
  'orgs',
  'overview',
  'payments',
  'public',
  'settings',
  'sites',
  'stripe',
  'webhook-endpoints',
  'widget',
  'workspace',
  'yandex',
]);

function extractRawPathname(rawUrl: string): string {
  const queryIdx = rawUrl.indexOf('?');
  const hashIdx = rawUrl.indexOf('#');
  let end = rawUrl.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;
  const withoutQuery = rawUrl.slice(0, end);

  const schemeEnd = withoutQuery.indexOf('://');
  if (schemeEnd !== -1) {
    const pathStart = withoutQuery.indexOf('/', schemeEnd + 3);
    return pathStart === -1 ? '/' : withoutQuery.slice(pathStart);
  }
  if (!withoutQuery) return '/';
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
}

function lenientDecodeForTargeting(rawPathname: string): string {
  return rawPathname.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function targetsApiNamespace(rawPathname: string): boolean {
  const decoded = lenientDecodeForTargeting(rawPathname).replace(/\\/g, '/').replace(/\/+/g, '/');
  const firstSegment = decoded.replace(/^\/+/, '').split('/')[0] ?? '';
  const withoutNullTail = firstSegment.replace(/\0.*$/, '');
  return withoutNullTail.toLowerCase() === 'api';
}

function badRequestResponse(message: string): Response {
  return Response.json(
    {
      error: {
        code: 'bad_request',
        message,
      },
    },
    { status: 400 },
  );
}

function notFoundResponse(method: string, path: string): Response {
  return Response.json(
    {
      error: {
        code: 'not_found',
        message: `No API route for ${method} ${path}.`,
        detail: { path },
      },
    },
    { status: 404 },
  );
}

export function apiPathGuardResponse(request: Request): Response | null {
  const rawPathname = extractRawPathname(request.url);
  if (!targetsApiNamespace(rawPathname)) return null;

  if (rawPathname.includes('//')) {
    return badRequestResponse('Repeated slashes are not allowed in API paths.');
  }
  if (/\0|%00/i.test(rawPathname)) {
    return badRequestResponse('Null bytes are not allowed in API paths.');
  }
  if (/%2f|%5c|\\/i.test(rawPathname)) {
    return badRequestResponse('Encoded path separators are not allowed in API paths.');
  }

  const trimmed = rawPathname.replace(/^\/+/, '').replace(/\/$/, '');
  const rawSegments = trimmed ? trimmed.split('/') : [];
  const decodedSegments: string[] = [];

  for (const segment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return badRequestResponse('Malformed percent-encoding in API path.');
    }
    if (decoded === '..') {
      return badRequestResponse('Path traversal segments are not allowed in API paths.');
    }
    if (decoded.includes('\0') || decoded.includes('/') || decoded.includes('\\')) {
      return badRequestResponse('Invalid character in API path.');
    }
    decodedSegments.push(decoded);
  }

  if (rawSegments[0] !== 'api') {
    return notFoundResponse(request.method, rawPathname);
  }

  if (rawSegments.length >= 2) {
    const canonicalNamespace = decodedSegments[1]!.toLowerCase();
    if (KNOWN_API_NAMESPACES.has(canonicalNamespace) && rawSegments[1] !== canonicalNamespace) {
      return notFoundResponse(request.method, rawPathname);
    }
  }

  return null;
}
