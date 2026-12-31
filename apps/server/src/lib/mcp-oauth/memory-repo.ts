import { randomUUID } from 'node:crypto';
import type {
  McpOAuthClientRecord,
  McpOAuthCodeRecord,
  McpOAuthRepository,
  McpOAuthTokenRecord,
  RotateRefreshTokenParams,
  RotateRefreshTokenResult,
} from './types';
import { normalizeResourceUrl, parseScopeList } from './verify';

export function createInMemoryMcpOAuthRepository(): McpOAuthRepository {
  const clients = new Map<string, McpOAuthClientRecord>();
  const codes = new Map<string, McpOAuthCodeRecord>();
  const tokens = new Map<string, McpOAuthTokenRecord>();

  return {
    async createClient(client: McpOAuthClientRecord): Promise<McpOAuthClientRecord> {
      if (client.tokenEndpointAuthMethod === 'none') {
        const existing = clients.get(client.clientId);
        if (existing) {
          return {
            ...existing,
            redirectUris: [...existing.redirectUris],
            grantTypes: [...existing.grantTypes],
            responseTypes: [...existing.responseTypes],
          };
        }
      }
      const record: McpOAuthClientRecord = {
        ...client,
        id: client.id ?? randomUUID(),
        redirectUris: [...client.redirectUris],
        grantTypes: [...client.grantTypes],
        responseTypes: [...client.responseTypes],
        createdAt: client.createdAt ?? new Date(),
      };
      clients.set(record.clientId, record);
      return {
        ...record,
        redirectUris: [...record.redirectUris],
        grantTypes: [...record.grantTypes],
        responseTypes: [...record.responseTypes],
      };
    },

    async getClientById(clientId: string): Promise<McpOAuthClientRecord | null> {
      const found = clients.get(clientId);
      return found
        ? {
            ...found,
            redirectUris: [...found.redirectUris],
            grantTypes: [...found.grantTypes],
            responseTypes: [...found.responseTypes],
          }
        : null;
    },

    async saveAuthorizationCode(code: McpOAuthCodeRecord): Promise<void> {
      const record: McpOAuthCodeRecord = {
        ...code,
        id: code.id ?? randomUUID(),
        createdAt: code.createdAt ?? new Date(),
      };
      codes.set(record.codeHash, record);
    },

    async getAuthorizationCode(codeHash: string, now: Date): Promise<McpOAuthCodeRecord | null> {
      const existing = codes.get(codeHash);
      if (
        !existing ||
        existing.consumedAt !== null ||
        existing.expiresAt.getTime() <= now.getTime()
      ) {
        return null;
      }
      return { ...existing };
    },

    async redeemAuthorizationCode(
      codeHash: string,
      now: Date,
      token: McpOAuthTokenRecord,
    ): Promise<McpOAuthCodeRecord | null> {
      const existing = codes.get(codeHash);
      if (
        !existing ||
        existing.consumedAt !== null ||
        existing.expiresAt.getTime() <= now.getTime()
      ) {
        return null;
      }
      if (
        existing.clientId !== token.clientId ||
        existing.userId !== token.userId ||
        existing.orgId !== token.orgId
      ) {
        return null;
      }
      existing.consumedAt = new Date(now.getTime());
      tokens.set(token.tokenHash, {
        ...token,
        id: token.id ?? randomUUID(),
        familyId: token.familyId || randomUUID(),
        createdAt: token.createdAt ?? new Date(now.getTime()),
      });
      return { ...existing };
    },

    async saveToken(token: McpOAuthTokenRecord): Promise<void> {
      const record: McpOAuthTokenRecord = {
        ...token,
        id: token.id ?? randomUUID(),
        familyId: token.familyId || randomUUID(),
        createdAt: token.createdAt ?? new Date(),
      };
      tokens.set(record.tokenHash, record);
    },

    async findActiveTokenByHash(tokenHash: string, now: Date): Promise<McpOAuthTokenRecord | null> {
      const existing = tokens.get(tokenHash);
      if (!existing) {
        return null;
      }
      if (existing.revokedAt !== null || existing.expiresAt.getTime() <= now.getTime()) {
        return null;
      }
      return { ...existing };
    },

    async rotateRefreshToken(params: RotateRefreshTokenParams): Promise<RotateRefreshTokenResult> {
      for (const existing of tokens.values()) {
        if (existing.refreshTokenHash !== params.refreshTokenHash) {
          continue;
        }
        if (existing.clientId !== params.clientId) {
          return { ok: false, reason: 'invalid_grant' };
        }
        if (existing.revokedAt !== null) {
          // Replay of a rotated refresh token: revoke the entire authorization family.
          for (const other of tokens.values()) {
            if (other.familyId === existing.familyId && other.revokedAt === null) {
              other.revokedAt = new Date(params.now.getTime());
            }
          }
          return { ok: false, reason: 'invalid_grant' };
        }
        if (
          existing.refreshExpiresAt !== null &&
          existing.refreshExpiresAt.getTime() <= params.now.getTime()
        ) {
          return { ok: false, reason: 'invalid_grant' };
        }
        if (
          params.requestedResource &&
          normalizeResourceUrl(params.requestedResource) !== normalizeResourceUrl(existing.resource)
        ) {
          return { ok: false, reason: 'invalid_target' };
        }
        let nextScope = existing.scope;
        if (params.requestedScope && params.requestedScope.trim().length > 0) {
          const grantedSet = new Set(parseScopeList(existing.scope));
          const requestedList = parseScopeList(params.requestedScope);
          if (requestedList.some((s) => !grantedSet.has(s))) {
            return { ok: false, reason: 'invalid_scope' };
          }
          nextScope = requestedList.join(' ');
        }
        existing.revokedAt = new Date(params.now.getTime());
        const nextRecord: McpOAuthTokenRecord = {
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
          createdAt: new Date(params.now.getTime()),
        };
        tokens.set(nextRecord.tokenHash, nextRecord);
        return { ok: true, token: { ...nextRecord } };
      }
      return { ok: false, reason: 'invalid_grant' };
    },

    async revokeTokenByHash(
      tokenOrRefreshHash: string,
      now: Date,
      clientId?: string,
    ): Promise<boolean> {
      for (const existing of tokens.values()) {
        if (clientId !== undefined && existing.clientId !== clientId) {
          continue;
        }
        if (
          existing.tokenHash === tokenOrRefreshHash ||
          existing.refreshTokenHash === tokenOrRefreshHash
        ) {
          if (existing.revokedAt === null) {
            existing.revokedAt = new Date(now.getTime());
          }
          return true;
        }
      }
      return false;
    },
  };
}
