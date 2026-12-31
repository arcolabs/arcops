import { randomUUID } from 'node:crypto';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { mcpOAuthClients, mcpOAuthCodes, mcpOAuthTokens } from '@/db/schema';

async function getSystemDb() {
  return (await import('@/lib/db/tenant')).systemDb;
}
import type {
  McpOAuthClientRecord,
  McpOAuthCodeRecord,
  McpOAuthRepository,
  McpOAuthTokenRecord,
  RotateRefreshTokenParams,
  RotateRefreshTokenResult,
} from './types';
import { normalizeResourceUrl, parseScopeList } from './verify';

function mapClient(row: typeof mcpOAuthClients.$inferSelect): McpOAuthClientRecord {
  return {
    id: row.id,
    clientId: row.clientId,
    clientSecretHash: row.clientSecretHash,
    clientName: row.clientName,
    redirectUris: Array.isArray(row.redirectUris) ? row.redirectUris.map(String) : [],
    grantTypes: Array.isArray(row.grantTypes) ? row.grantTypes.map(String) : [],
    responseTypes: Array.isArray(row.responseTypes) ? row.responseTypes.map(String) : [],
    scope: row.scope,
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    createdAt: row.createdAt,
  };
}

function mapCode(row: typeof mcpOAuthCodes.$inferSelect): McpOAuthCodeRecord {
  return {
    id: row.id,
    codeHash: row.codeHash,
    clientId: row.clientId,
    userId: row.userId,
    orgId: row.orgId,
    redirectUri: row.redirectUri,
    scope: row.scope,
    resource: row.resource,
    codeChallenge: row.codeChallenge,
    codeChallengeMethod: 'S256',
    nonce: row.nonce,
    authTime: row.authTime,
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
    createdAt: row.createdAt,
  };
}

function mapToken(row: typeof mcpOAuthTokens.$inferSelect): McpOAuthTokenRecord {
  return {
    id: row.id,
    tokenHash: row.tokenHash,
    refreshTokenHash: row.refreshTokenHash,
    familyId: row.familyId,
    clientId: row.clientId,
    userId: row.userId,
    orgId: row.orgId,
    scope: row.scope,
    resource: row.resource,
    expiresAt: row.expiresAt,
    refreshExpiresAt: row.refreshExpiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
  };
}

export function createPostgresMcpOAuthRepository(): McpOAuthRepository {
  return {
    async createClient(client: McpOAuthClientRecord): Promise<McpOAuthClientRecord> {
      const systemDb = await getSystemDb();
      const [inserted] = await systemDb
        .insert(mcpOAuthClients)
        .values({
          id: client.id ?? randomUUID(),
          clientId: client.clientId,
          clientSecretHash: client.clientSecretHash ?? null,
          clientName: client.clientName,
          redirectUris: [...client.redirectUris],
          grantTypes: [...client.grantTypes],
          responseTypes: [...client.responseTypes],
          scope: client.scope,
          tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
          createdAt: client.createdAt ?? new Date(),
        })
        .onConflictDoNothing({ target: mcpOAuthClients.clientId })
        .returning();
      if (inserted) {
        return mapClient(inserted);
      }
      const [existing] = await systemDb
        .select()
        .from(mcpOAuthClients)
        .where(eq(mcpOAuthClients.clientId, client.clientId))
        .limit(1);
      if (!existing) {
        throw new Error('Failed to insert mcp_oauth_clients row');
      }
      return mapClient(existing);
    },

    async getClientById(clientId: string): Promise<McpOAuthClientRecord | null> {
      const systemDb = await getSystemDb();
      const [row] = await systemDb
        .select()
        .from(mcpOAuthClients)
        .where(eq(mcpOAuthClients.clientId, clientId))
        .limit(1);
      return row ? mapClient(row) : null;
    },

    async saveAuthorizationCode(code: McpOAuthCodeRecord): Promise<void> {
      const systemDb = await getSystemDb();
      await systemDb.insert(mcpOAuthCodes).values({
        id: code.id ?? randomUUID(),
        codeHash: code.codeHash,
        clientId: code.clientId,
        userId: code.userId,
        orgId: code.orgId,
        redirectUri: code.redirectUri,
        scope: code.scope,
        resource: code.resource ?? null,
        codeChallenge: code.codeChallenge,
        codeChallengeMethod: code.codeChallengeMethod,
        nonce: code.nonce ?? null,
        authTime: code.authTime ?? null,
        expiresAt: code.expiresAt,
        consumedAt: code.consumedAt ?? null,
        createdAt: code.createdAt ?? new Date(),
      });
    },

    async getAuthorizationCode(codeHash: string, now: Date): Promise<McpOAuthCodeRecord | null> {
      const systemDb = await getSystemDb();
      const [row] = await systemDb
        .select()
        .from(mcpOAuthCodes)
        .where(
          and(
            eq(mcpOAuthCodes.codeHash, codeHash),
            isNull(mcpOAuthCodes.consumedAt),
            gt(mcpOAuthCodes.expiresAt, now),
          ),
        )
        .limit(1);
      return row ? mapCode(row) : null;
    },

    async redeemAuthorizationCode(
      codeHash: string,
      now: Date,
      token: McpOAuthTokenRecord,
    ): Promise<McpOAuthCodeRecord | null> {
      const systemDb = await getSystemDb();
      return systemDb.transaction(async (tx) => {
        const [consumed] = await tx
          .update(mcpOAuthCodes)
          .set({ consumedAt: now })
          .where(
            and(
              eq(mcpOAuthCodes.codeHash, codeHash),
              isNull(mcpOAuthCodes.consumedAt),
              gt(mcpOAuthCodes.expiresAt, now),
              eq(mcpOAuthCodes.clientId, token.clientId),
              eq(mcpOAuthCodes.userId, token.userId),
              eq(mcpOAuthCodes.orgId, token.orgId),
            ),
          )
          .returning();
        if (!consumed) return null;

        await tx.insert(mcpOAuthTokens).values({
          id: token.id ?? randomUUID(),
          tokenHash: token.tokenHash,
          refreshTokenHash: token.refreshTokenHash ?? null,
          familyId: token.familyId || randomUUID(),
          clientId: token.clientId,
          userId: token.userId,
          orgId: token.orgId,
          scope: token.scope,
          resource: token.resource,
          expiresAt: token.expiresAt,
          refreshExpiresAt: token.refreshExpiresAt ?? null,
          revokedAt: token.revokedAt ?? null,
          createdAt: token.createdAt ?? now,
        });
        return mapCode(consumed);
      });
    },

    async saveToken(token: McpOAuthTokenRecord): Promise<void> {
      const systemDb = await getSystemDb();
      await systemDb.insert(mcpOAuthTokens).values({
        id: token.id ?? randomUUID(),
        tokenHash: token.tokenHash,
        refreshTokenHash: token.refreshTokenHash ?? null,
        familyId: token.familyId || randomUUID(),
        clientId: token.clientId,
        userId: token.userId,
        orgId: token.orgId,
        scope: token.scope,
        resource: token.resource,
        expiresAt: token.expiresAt,
        refreshExpiresAt: token.refreshExpiresAt ?? null,
        revokedAt: token.revokedAt ?? null,
        createdAt: token.createdAt ?? new Date(),
      });
    },

    async findActiveTokenByHash(tokenHash: string, now: Date): Promise<McpOAuthTokenRecord | null> {
      const systemDb = await getSystemDb();
      const [row] = await systemDb
        .select()
        .from(mcpOAuthTokens)
        .where(
          and(
            eq(mcpOAuthTokens.tokenHash, tokenHash),
            isNull(mcpOAuthTokens.revokedAt),
            gt(mcpOAuthTokens.expiresAt, now),
          ),
        )
        .limit(1);
      return row ? mapToken(row) : null;
    },

    async rotateRefreshToken(params: RotateRefreshTokenParams): Promise<RotateRefreshTokenResult> {
      const systemDb = await getSystemDb();
      return systemDb.transaction(async (tx): Promise<RotateRefreshTokenResult> => {
        // Acquire a per-family advisory lock before reading state so a concurrent
        // replay revocation cannot miss a successor row about to be inserted.
        const [peek] = await tx
          .select({ familyId: mcpOAuthTokens.familyId })
          .from(mcpOAuthTokens)
          .where(eq(mcpOAuthTokens.refreshTokenHash, params.refreshTokenHash))
          .limit(1);

        if (peek?.familyId) {
          const lockKey = `mcp_oauth_family:${peek.familyId}`;
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
        }

        const [row] = await tx
          .select()
          .from(mcpOAuthTokens)
          .where(eq(mcpOAuthTokens.refreshTokenHash, params.refreshTokenHash))
          .limit(1)
          .for('update');

        if (!row) return { ok: false, reason: 'invalid_grant' };
        const existing = mapToken(row);
        if (existing.clientId !== params.clientId) {
          return { ok: false, reason: 'invalid_grant' };
        }

        if (existing.revokedAt !== null) {
          // Replay of an already-rotated refresh token: revoke the entire family.
          await tx
            .update(mcpOAuthTokens)
            .set({ revokedAt: params.now })
            .where(
              and(eq(mcpOAuthTokens.familyId, existing.familyId), isNull(mcpOAuthTokens.revokedAt)),
            );
          return { ok: false, reason: 'invalid_grant' };
        }

        if (existing.refreshExpiresAt && existing.refreshExpiresAt <= params.now) {
          return { ok: false, reason: 'invalid_grant' };
        }

        if (
          params.requestedResource &&
          normalizeResourceUrl(params.requestedResource) !== normalizeResourceUrl(existing.resource)
        ) {
          return { ok: false, reason: 'invalid_target' };
        }

        let nextScope = existing.scope;
        const requested = parseScopeList(params.requestedScope ?? '');
        if (requested.length > 0) {
          const granted = new Set(parseScopeList(existing.scope));
          if (!requested.every((s) => granted.has(s))) {
            return { ok: false, reason: 'invalid_scope' };
          }
          nextScope = requested.join(' ');
        }

        await tx
          .update(mcpOAuthTokens)
          .set({ revokedAt: params.now })
          .where(eq(mcpOAuthTokens.id, existing.id!));

        const [inserted] = await tx
          .insert(mcpOAuthTokens)
          .values({
            id: randomUUID(),
            tokenHash: params.nextTokenHash,
            refreshTokenHash: params.nextRefreshTokenHash,
            familyId: existing.familyId,
            clientId: existing.clientId,
            userId: existing.userId,
            orgId: existing.orgId,
            scope: nextScope,
            resource: existing.resource,
            expiresAt: params.nextExpiresAt,
            refreshExpiresAt: params.nextRefreshExpiresAt,
            revokedAt: null,
            createdAt: params.now,
          })
          .returning();

        if (!inserted) {
          throw new Error('Failed to insert rotated mcp_oauth_tokens row');
        }
        return { ok: true, token: mapToken(inserted) };
      });
    },

    async revokeTokenByHash(
      tokenOrRefreshHash: string,
      now: Date,
      clientId?: string,
    ): Promise<boolean> {
      const matchHash = or(
        eq(mcpOAuthTokens.tokenHash, tokenOrRefreshHash),
        eq(mcpOAuthTokens.refreshTokenHash, tokenOrRefreshHash),
      );
      const condition =
        clientId !== undefined ? and(matchHash, eq(mcpOAuthTokens.clientId, clientId)) : matchHash;
      const systemDb = await getSystemDb();
      const updated = await systemDb
        .update(mcpOAuthTokens)
        .set({
          revokedAt: sql`COALESCE(${mcpOAuthTokens.revokedAt}, ${now})`,
        })
        .where(condition)
        .returning({ id: mcpOAuthTokens.id });
      return updated.length > 0;
    },
  };
}
