import { createRemoteJWKSet, jwtVerify } from 'jose';
import { parse } from 'cookie';

const TEAM_DOMAIN = process.env.CF_ACCESS_TEAM_DOMAIN;
const AUD = process.env.CF_ACCESS_AUD;
const DEV_EMAIL = process.env.DEV_AUTO_LOGIN_EMAIL;

let jwksCache: ReturnType<typeof createRemoteJWKSet> | null = null;
function getJwks() {
  if (!jwksCache) {
    jwksCache = createRemoteJWKSet(new URL(`https://${TEAM_DOMAIN}/cdn-cgi/access/certs`));
  }
  return jwksCache;
}

export async function verifyCfAccessJwt(req) {
  if (process.env.NODE_ENV !== 'production' && DEV_EMAIL) {
    return { email: DEV_EMAIL.toLowerCase() };
  }

  if (!TEAM_DOMAIN || !AUD) {
    throw new Error('CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set');
  }

  const cookies = parse(req.headers.cookie || '');
  const token = req.headers['cf-access-jwt-assertion'] || cookies.CF_Authorization;
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, getJwks(), {
      issuer: `https://${TEAM_DOMAIN}`,
      audience: AUD,
    });
    if (!payload.email) return null;
    return { email: String(payload.email).toLowerCase(), sub: payload.sub };
  } catch {
    return null;
  }
}
