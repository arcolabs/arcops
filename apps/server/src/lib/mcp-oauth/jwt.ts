import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

export interface RsaSigningKey {
  kid: string;
  privateKeyPem: string;
  publicJwk: Record<string, unknown>;
}

/** RFC 7638 thumbprint of an RSA public JWK, used as its `kid`. */
export function rsaJwkThumbprint(jwk: { e?: unknown; n?: unknown }): string {
  const canonical = JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n });
  return createHash('sha256').update(canonical).digest('base64url');
}

export function publicJwkFromPrivatePem(privateKeyPem: string): Record<string, unknown> {
  const jwk = createPublicKey(createPrivateKey(privateKeyPem)).export({
    format: 'jwk',
  }) as Record<string, unknown>;
  const kid = rsaJwkThumbprint(jwk);
  return { kty: 'RSA', n: jwk.n, e: jwk.e, kid, alg: 'RS256', use: 'sig' };
}

export function generateRsaSigningKey(): RsaSigningKey {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const publicJwk = publicJwkFromPrivatePem(privateKeyPem);
  return { kid: String(publicJwk.kid), privateKeyPem, publicJwk };
}

/** Compact JWS with RS256. */
export function signJwtRs256(
  claims: Record<string, unknown>,
  key: Pick<RsaSigningKey, 'kid' | 'privateKeyPem'>,
): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid }));
  const payload = b64url(JSON.stringify(claims));
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    createPrivateKey(key.privateKeyPem),
  );
  return `${header}.${payload}.${b64url(signature)}`;
}

/** Verifies an RS256 compact JWS against a public JWK and returns its claims, or null. */
export function verifyJwtRs256(
  token: string,
  publicJwk: Record<string, unknown>,
): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  let parsedHeader: { alg?: unknown; kid?: unknown };
  try {
    parsedHeader = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (parsedHeader.alg !== 'RS256' || parsedHeader.kid !== publicJwk.kid) return null;
  const key = createPublicKey({
    key: { kty: 'RSA', n: publicJwk.n, e: publicJwk.e } as never,
    format: 'jwk',
  });
  const ok = verify(
    'RSA-SHA256',
    Buffer.from(`${header}.${payload}`),
    key,
    Buffer.from(signature, 'base64url'),
  );
  if (!ok) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}
