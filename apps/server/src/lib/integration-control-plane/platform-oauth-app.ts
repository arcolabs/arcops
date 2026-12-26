// Platform-level OAuth app credential storage (the provider app Arcops
// itself registers with Google/Bing, as opposed to a tenant's connection).
// One canonical implementation: env-first read, encrypted app_settings
// persistence with credential-version bump, bounded input validation, and
// atomic writes. Bing and GSC previously implemented this twice — the GSC
// copy was a degraded snapshot (no validation, no transaction, no audit).

import { inArray, sql } from 'drizzle-orm';

import { appSettings } from '@/db/schema';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import { systemDb } from '@/lib/db/tenant';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';

export type PlatformOAuthAppKeys = {
  /** app_settings keys for the encrypted pair. */
  idKey: string;
  secretKey: string;
  /** Environment variables that win over the DB when both are set. */
  envId: string;
  envSecret: string;
};

export type PlatformOAuthAppCredentials = {
  clientId: string | null;
  clientSecret: string | null;
};

export async function readPlatformOAuthAppCredentials(
  keys: PlatformOAuthAppKeys,
): Promise<PlatformOAuthAppCredentials> {
  const envClientId = process.env[keys.envId]?.trim();
  const envClientSecret = process.env[keys.envSecret]?.trim();
  if (envClientId && envClientSecret) {
    return { clientId: envClientId, clientSecret: envClientSecret };
  }
  const rows = await systemDb
    .select({
      key: appSettings.key,
      value: appSettings.value,
      ciphertextKeyId: appSettings.ciphertextKeyId,
    })
    .from(appSettings)
    .where(inArray(appSettings.key, [keys.idKey, keys.secretKey]));
  const map = Object.fromEntries(rows.map((row) => [row.key, row]));
  return {
    clientId: decrypt(map[keys.idKey]?.value, map[keys.idKey]?.ciphertextKeyId),
    clientSecret: decrypt(map[keys.secretKey]?.value, map[keys.secretKey]?.ciphertextKeyId),
  };
}

function bounded(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength;
}

export async function savePlatformOAuthAppCredentials(input: {
  keys: PlatformOAuthAppKeys;
  clientId: string;
  clientSecret: string;
  /** When set with audit, the credential write and its audit row commit
   *  atomically in one transaction. */
  actor?: { userId?: number | null; email: string };
  audit?: { action: string; targetId: string };
}): Promise<void> {
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  if (!bounded(clientId, 512) || !bounded(clientSecret, 16_384)) {
    throw new Error('credential_invalid');
  }
  await systemDb.transaction(async (tx) => {
    await tx
      .insert(appSettings)
      .values([
        {
          key: input.keys.idKey,
          value: encrypt(clientId),
          ciphertextKeyId: currentCiphertextKeyId(),
          credentialVersion: 1,
        },
        {
          key: input.keys.secretKey,
          value: encrypt(clientSecret),
          ciphertextKeyId: currentCiphertextKeyId(),
          credentialVersion: 1,
        },
      ])
      .onConflictDoUpdate({
        target: appSettings.key,
        set: {
          value: sql`excluded.value`,
          ciphertextKeyId: sql`excluded.ciphertext_key_id`,
          credentialVersion: sql`${appSettings.credentialVersion} + 1`,
          updatedAt: sql`now()`,
        },
      });
    const { actor, audit } = input;
    if (actor && audit) {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'platform',
        actor,
        action: audit.action,
        targetType: 'platform_integration',
        targetId: audit.targetId,
      });
    }
  });
}

export async function clearPlatformOAuthAppCredentials(input: {
  keys: PlatformOAuthAppKeys;
  actor?: { userId?: number | null; email: string };
  audit?: { action: string; targetId: string };
}): Promise<void> {
  const { actor, audit } = input;
  if (actor && audit) {
    await systemDb.transaction(async (tx) => {
      await tx
        .delete(appSettings)
        .where(inArray(appSettings.key, [input.keys.idKey, input.keys.secretKey]));
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'platform',
        actor,
        action: audit.action,
        targetType: 'platform_integration',
        targetId: audit.targetId,
      });
    });
    return;
  }
  await systemDb
    .delete(appSettings)
    .where(inArray(appSettings.key, [input.keys.idKey, input.keys.secretKey]));
}
