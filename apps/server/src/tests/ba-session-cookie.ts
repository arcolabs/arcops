// Better Auth issues a SIGNED session cookie (better-call `signCookieValue`):
//   encodeURIComponent(`${token}.${base64(HMAC-SHA256(secret, token))}`)
// getSession rejects the raw DB token - the cookie value must carry the HMAC.
// Mirror that format here so route-level suites drive the REAL auth path
// instead of mocking it. Three suites need it now (cross-tenant,
// gsc-tenant-boundary, seo-onboarding-read-gate); the copies had already
// drifted in naming only, which is the usual first step of a real drift.
export async function signSessionCookie(token: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(token));
  const encoded = btoa(String.fromCharCode(...new Uint8Array(signature)));
  return encodeURIComponent(`${token}.${encoded}`);
}
