import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { apiTokens } from '@/db/schema';
import { legacyTokensAccepted } from './legacy-token-policy';

export type Scope = 'read' | 'write' | 'send' | 'agent_runtime';

// Scope ladder: 'send' implies 'write' implies 'read'.
// 'agent_runtime' is strictly isolated and NEVER implies read/write/send.
const ORDER: Record<'read' | 'write' | 'send', number> = { read: 0, write: 1, send: 2 };

export function scopeAllows(have: Scope, need: Scope): boolean {
  if (have === 'agent_runtime') {
    return need === 'agent_runtime';
  }
  if (need === 'agent_runtime') {
    return false;
  }
  return ORDER[have] >= ORDER[need];
}

export function isScope(s: string): s is Scope {
  return s === 'read' || s === 'write' || s === 'send' || s === 'agent_runtime';
}

// Token format: `ts_` + 32 url-safe random bytes (base64url, no padding).
// Total length ~46 chars. Easy to grep, hard to brute force.
export function generateToken(): string {
  return 'ts_' + randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export type TokenRow = {
  id: number;
  userId: number;
  email: string | null;
  scope: Scope;
};

// Look up a token by plaintext, validate it's not revoked, bump last_used_at.
// Returns null on any failure (revoked, missing, malformed).
export async function verifyToken(plaintext: string): Promise<TokenRow | null> {
  if (!legacyTokensAccepted()) return null;
  if (!plaintext.startsWith('ts_')) return null;
  const hash = hashToken(plaintext);
  const rows = await db.execute(sql`
    SELECT t.id, t.user_id, t.scope, t.revoked_at, u.email
      FROM api_tokens t
      JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = ${hash}
     LIMIT 1
  `);
  const row = (rows as any[])[0];
  if (!row || row.revoked_at) return null;
  if (!isScope(row.scope)) return null;
  // Fire-and-forget last-used update; don't block request on it.
  db.update(apiTokens)
    .set({ lastUsedAt: new Date() })
    .where(eq(apiTokens.id, row.id))
    .catch(() => {});
  return { id: row.id, userId: row.user_id, email: row.email, scope: row.scope };
}

export async function createToken(userId: number, name: string, scope: Scope) {
  const plaintext = generateToken();
  const tokenHash = hashToken(plaintext);
  const [row] = await db.insert(apiTokens).values({ userId, name, tokenHash, scope }).returning({
    id: apiTokens.id,
    name: apiTokens.name,
    scope: apiTokens.scope,
    createdAt: apiTokens.createdAt,
  });
  return { ...row, plaintext }; // plaintext returned ONCE
}

export async function listTokensForUser(userId: number) {
  return db
    .select({
      id: apiTokens.id,
      name: apiTokens.name,
      scope: apiTokens.scope,
      createdAt: apiTokens.createdAt,
      lastUsedAt: apiTokens.lastUsedAt,
      revokedAt: apiTokens.revokedAt,
    })
    .from(apiTokens)
    .where(eq(apiTokens.userId, userId));
}

export async function revokeToken(userId: number, tokenId: number): Promise<boolean> {
  const result = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)),
    )
    .returning({ id: apiTokens.id });
  return result.length > 0;
}
