import { constantTimeEqual, sha256Base64Url } from './crypto';

const CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

export function isValidCodeVerifier(verifier: string): boolean {
  return CODE_VERIFIER_RE.test(verifier);
}

export function isValidCodeChallenge(challenge: string): boolean {
  return CODE_CHALLENGE_RE.test(challenge);
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!isValidCodeVerifier(codeVerifier) || !isValidCodeChallenge(codeChallenge)) {
    return false;
  }
  const computed = sha256Base64Url(codeVerifier);
  return constantTimeEqual(computed, codeChallenge);
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

/**
 * Exact private-use-scheme redirect URIs (RFC 8252 section 7.1) of native MCP
 * clients that cannot use https or loopback callbacks. Matched as whole strings;
 * PKCE S256 stays mandatory for every client.
 */
export const NATIVE_APP_REDIRECT_URIS: ReadonlySet<string> = new Set([
  'cursor://anysphere.cursor-mcp/oauth/callback',
]);

export function validateRedirectUriForRegistration(
  rawUri: string,
): { valid: true; url: URL } | { valid: false; reason: string } {
  if (typeof rawUri !== 'string' || rawUri.trim() !== rawUri || rawUri.length === 0) {
    return { valid: false, reason: 'Redirect URI must be a non-empty string' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return { valid: false, reason: 'Redirect URI is not a valid URL' };
  }
  if (parsed.hash.length > 0) {
    return { valid: false, reason: 'Redirect URI must not contain a fragment' };
  }
  if (parsed.protocol === 'https:') {
    return { valid: true, url: parsed };
  }
  if (NATIVE_APP_REDIRECT_URIS.has(rawUri)) {
    return { valid: true, url: parsed };
  }
  if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) {
    return { valid: true, url: parsed };
  }
  return {
    valid: false,
    reason:
      'Redirect URI must use https, loopback http (localhost, 127.0.0.1, [::1]), or an allowlisted native client URI',
  };
}

export function redirectUriMatches(requested: string, registeredUris: readonly string[]): boolean {
  const parsedRequested = validateRedirectUriForRegistration(requested);
  if (!parsedRequested.valid) {
    return false;
  }
  const reqUrl = parsedRequested.url;
  const reqIsLoopbackHttp = reqUrl.protocol === 'http:' && isLoopbackHostname(reqUrl.hostname);

  for (const candidate of registeredUris) {
    if (candidate === requested) {
      return true;
    }
    if (!reqIsLoopbackHttp) {
      continue;
    }
    let regUrl: URL;
    try {
      regUrl = new URL(candidate);
    } catch {
      continue;
    }
    // RFC 8252 §7.3: loopback redirect URIs allow any ephemeral port.
    if (
      regUrl.protocol === 'http:' &&
      isLoopbackHostname(regUrl.hostname) &&
      regUrl.hostname.toLowerCase() === reqUrl.hostname.toLowerCase() &&
      regUrl.pathname === reqUrl.pathname &&
      regUrl.search === reqUrl.search
    ) {
      return true;
    }
  }
  return false;
}
