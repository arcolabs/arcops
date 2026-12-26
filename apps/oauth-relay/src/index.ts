const CLOUDFLARE_TOKEN_ENDPOINT = 'https://dash.cloudflare.com/oauth2/token';
const CLOUDFLARE_REVOKE_ENDPOINT = 'https://dash.cloudflare.com/oauth2/revoke';
const MAX_BODY_BYTES = 32 * 1024;

type RelayRoute = {
  endpoint: string;
  validate: (params: URLSearchParams) => boolean;
};

function encodeFormComponent(value: string): string {
  return new URLSearchParams({ value }).toString().slice('value='.length);
}

function basicAuth(env: Env): string {
  const clientId = encodeFormComponent(env.CLOUDFLARE_OAUTH_CLIENT_ID);
  const clientSecret = encodeFormComponent(env.CLOUDFLARE_OAUTH_CLIENT_SECRET);
  return `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
}

async function digest(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
}

function timingSafeEqual(left: ArrayBuffer, right: ArrayBuffer): boolean {
  const leftBytes = new Uint8Array(left);
  const rightBytes = new Uint8Array(right);
  let different = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    different |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return different === 0;
}

async function authorized(request: Request, env: Env): Promise<boolean> {
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return false;
  const presented = authorization.slice('Bearer '.length);
  if (!presented || presented.length > 512) return false;
  const [presentedDigest, expectedDigest] = await Promise.all([
    digest(presented),
    digest(env.RELAY_AUTH_SECRET),
  ]);
  return timingSafeEqual(presentedDigest, expectedDigest);
}

function hasOnlyUniqueKeys(params: URLSearchParams, allowed: Set<string>): boolean {
  const seen = new Set<string>();
  for (const [key] of params) {
    if (!allowed.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function validTokenRequest(params: URLSearchParams): boolean {
  const allowed = new Set(['grant_type', 'code', 'redirect_uri', 'code_verifier', 'refresh_token']);
  if (!hasOnlyUniqueKeys(params, allowed)) return false;
  const grantType = params.get('grant_type');
  if (grantType === 'authorization_code') {
    return Boolean(
      params.get('code') &&
      params.get('redirect_uri') &&
      params.get('code_verifier') &&
      !params.has('refresh_token'),
    );
  }
  if (grantType === 'refresh_token') {
    return Boolean(
      params.get('refresh_token') &&
      !params.has('code') &&
      !params.has('redirect_uri') &&
      !params.has('code_verifier'),
    );
  }
  return false;
}

function validRevokeRequest(params: URLSearchParams): boolean {
  if (!hasOnlyUniqueKeys(params, new Set(['token', 'token_type_hint']))) return false;
  const hint = params.get('token_type_hint');
  return Boolean(
    params.get('token') && (!hint || hint === 'refresh_token' || hint === 'access_token'),
  );
}

function routeFor(pathname: string): RelayRoute | null {
  if (pathname === '/oauth/token') {
    return { endpoint: CLOUDFLARE_TOKEN_ENDPOINT, validate: validTokenRequest };
  }
  if (pathname === '/oauth/revoke') {
    return { endpoint: CLOUDFLARE_REVOKE_ENDPOINT, validate: validRevokeRequest };
  }
  return null;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return json({ ok: true });
    }
    const route = routeFor(url.pathname);
    if (!route) {
      return json({ error: 'Not found' }, 404);
    }
    if (request.method !== 'POST') {
      return json({ error: 'Method not allowed' }, 405);
    }
    if (!(await authorized(request, env))) {
      return json({ error: 'Unauthorized' }, 401);
    }
    const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.startsWith('application/x-www-form-urlencoded')) {
      return json({ error: 'Unsupported media type' }, 415);
    }
    const declaredLength = Number(request.headers.get('content-length') ?? '0');
    if (!Number.isFinite(declaredLength) || declaredLength < 0 || declaredLength > MAX_BODY_BYTES) {
      return json({ error: 'Request body too large' }, 413);
    }

    const body = await request.text();
    if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) {
      return json({ error: 'Request body too large' }, 413);
    }
    const params = new URLSearchParams(body);
    if (!route.validate(params)) {
      return json({ error: 'Invalid OAuth request' }, 400);
    }

    try {
      const upstream = await fetch(route.endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: basicAuth(env),
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'arcops-cloudflare-oauth-relay/1.0',
        },
        body,
        redirect: 'manual',
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        console.error('Cloudflare OAuth upstream returned an unexpected redirect.', {
          status: upstream.status,
          route: url.pathname,
        });
        return json({ error: 'OAuth upstream returned an invalid response' }, 502);
      }

      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (error) {
      console.error('Cloudflare OAuth upstream request failed.', {
        route: url.pathname,
        error: error instanceof Error ? error.name : 'UnknownError',
      });
      return json({ error: 'OAuth upstream is temporarily unavailable' }, 502);
    }
  },
};
