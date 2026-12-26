import { pgTable, text, timestamp, jsonb, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { organization, user } from './auth';

export const mcpOAuthClients = pgTable('mcp_oauth_clients', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().unique(),
  clientSecretHash: text('client_secret_hash'),
  clientName: text('client_name').notNull(),
  redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
  grantTypes: jsonb('grant_types').$type<string[]>().notNull(),
  responseTypes: jsonb('response_types').$type<string[]>().notNull(),
  scope: text('scope').notNull(),
  tokenEndpointAuthMethod: text('token_endpoint_auth_method').default('none').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
});

export const mcpOAuthCodes = pgTable(
  'mcp_oauth_codes',
  {
    id: text('id').primaryKey(),
    codeHash: text('code_hash').notNull(),
    clientId: text('client_id')
      .notNull()
      .references(() => mcpOAuthClients.clientId, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    scope: text('scope').notNull(),
    resource: text('resource'),
    codeChallenge: text('code_challenge').notNull(),
    codeChallengeMethod: text('code_challenge_method').default('S256').notNull(),
    nonce: text('nonce'),
    authTime: timestamp('auth_time', { withTimezone: true, mode: 'date' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('mcp_oauth_codes_code_hash_uq').on(t.codeHash),
    index('mcp_oauth_codes_client_id_idx').on(t.clientId),
    index('mcp_oauth_codes_expires_at_idx').on(t.expiresAt),
  ],
);

export const mcpOAuthTokens = pgTable(
  'mcp_oauth_tokens',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull(),
    refreshTokenHash: text('refresh_token_hash'),
    familyId: text('family_id').notNull(),
    clientId: text('client_id')
      .notNull()
      .references(() => mcpOAuthClients.clientId, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    resource: text('resource').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('mcp_oauth_tokens_token_hash_uq').on(t.tokenHash),
    uniqueIndex('mcp_oauth_tokens_refresh_token_hash_uq').on(t.refreshTokenHash),
    index('mcp_oauth_tokens_family_id_idx').on(t.familyId),
    index('mcp_oauth_tokens_user_org_idx').on(t.userId, t.orgId),
    index('mcp_oauth_tokens_expires_at_idx').on(t.expiresAt),
  ],
);

export const mcpOAuthSigningKeys = pgTable('mcp_oauth_signing_keys', {
  kid: text('kid').primaryKey(),
  alg: text('alg').default('RS256').notNull(),
  privateKeyCiphertext: text('private_key_ciphertext').notNull(),
  publicJwk: jsonb('public_jwk').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
});
