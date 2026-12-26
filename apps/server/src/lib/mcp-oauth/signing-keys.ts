import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { mcpOAuthSigningKeys } from '@/db/schema';
import { decrypt, encrypt } from '@/lib/crypto';
import { generateRsaSigningKey, type RsaSigningKey } from './jwt';

async function getSystemDb() {
  return (await import('@/lib/db/tenant')).systemDb;
}

function wrappingKey(secret: string): Buffer {
  if (!secret || secret.length < 32) {
    throw new Error('A secret of at least 32 characters is required to protect OIDC signing keys');
  }
  return Buffer.from(
    hkdfSync('sha256', secret, 'arcops-mcp-oauth-signing-keys', 'oidc-signing-key-v1', 32),
  );
}

export function encryptOidcSigningKey(privateKeyPem: string, secret?: string): string {
  const effectiveSecret = secret?.trim() ?? process.env.BETTER_AUTH_SECRET?.trim() ?? '';
  if (effectiveSecret.length >= 32) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', wrappingKey(effectiveSecret), iv);
    const ciphertext = Buffer.concat([cipher.update(privateKeyPem, 'utf8'), cipher.final()]);
    return [
      'v1',
      iv.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
      ciphertext.toString('base64url'),
    ].join('.');
  }
  const encrypted = encrypt(privateKeyPem);
  if (!encrypted) {
    throw new Error('Unable to encrypt OIDC signing key');
  }
  return `appkey.${encrypted}`;
}

export function decryptOidcSigningKey(sealed: string, secret?: string): string {
  if (sealed.startsWith('appkey.')) {
    const plain = decrypt(sealed.slice('appkey.'.length));
    if (!plain) throw new Error('Unable to decrypt appkey-wrapped OIDC signing key');
    return plain;
  }
  const [version, iv, tag, ciphertext] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !ciphertext) {
    throw new Error('Unsupported signing key envelope');
  }
  const effectiveSecret = secret?.trim() ?? process.env.BETTER_AUTH_SECRET?.trim() ?? '';
  const decipher = createDecipheriv(
    'aes-256-gcm',
    wrappingKey(effectiveSecret),
    Buffer.from(iv, 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Returns the newest stored RS256 key decryptable with the current secret,
 * creating one under a Postgres transaction advisory lock when none exists.
 */
export async function getOrCreateMcpOidcSigningKey(secret?: string): Promise<RsaSigningKey> {
  const systemDb = await getSystemDb();
  const findUsable = async (): Promise<RsaSigningKey | null> => {
    const rows = await systemDb
      .select({
        kid: mcpOAuthSigningKeys.kid,
        privateKeyCiphertext: mcpOAuthSigningKeys.privateKeyCiphertext,
        publicJwk: mcpOAuthSigningKeys.publicJwk,
      })
      .from(mcpOAuthSigningKeys)
      .where(eq(mcpOAuthSigningKeys.alg, 'RS256'))
      .orderBy(desc(mcpOAuthSigningKeys.createdAt), asc(mcpOAuthSigningKeys.kid));

    for (const row of rows) {
      try {
        return {
          kid: row.kid,
          privateKeyPem: decryptOidcSigningKey(row.privateKeyCiphertext, secret),
          publicJwk: row.publicJwk,
        };
      } catch {
        // Key sealed under a rotated secret: keep its public half in JWKS and try the next row.
      }
    }
    return null;
  };

  const existing = await findUsable();
  if (existing) return existing;

  const fresh = generateRsaSigningKey();
  await systemDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('arcops_mcp_oidc_signing_key'))`);
    const rows = await tx
      .select({ privateKeyCiphertext: mcpOAuthSigningKeys.privateKeyCiphertext })
      .from(mcpOAuthSigningKeys)
      .where(eq(mcpOAuthSigningKeys.alg, 'RS256'));

    const alreadyCreated = rows.some((row) => {
      try {
        decryptOidcSigningKey(row.privateKeyCiphertext, secret);
        return true;
      } catch {
        return false;
      }
    });
    if (!alreadyCreated) {
      await tx.insert(mcpOAuthSigningKeys).values({
        kid: fresh.kid,
        alg: 'RS256',
        privateKeyCiphertext: encryptOidcSigningKey(fresh.privateKeyPem, secret),
        publicJwk: fresh.publicJwk,
      });
    }
  });

  const created = await findUsable();
  if (!created) {
    throw new Error('OIDC signing key could not be created');
  }
  return created;
}

export async function listMcpOidcPublicKeys(): Promise<Record<string, unknown>[]> {
  const systemDb = await getSystemDb();
  const rows = await systemDb
    .select({ publicJwk: mcpOAuthSigningKeys.publicJwk })
    .from(mcpOAuthSigningKeys)
    .where(eq(mcpOAuthSigningKeys.alg, 'RS256'))
    .orderBy(asc(mcpOAuthSigningKeys.createdAt), asc(mcpOAuthSigningKeys.kid));
  return rows.map((row) => row.publicJwk);
}
