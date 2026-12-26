// src/lib/integrations/email/factory.ts
//
// Pure (DB-free) construction of an EmailProvider from a site_integrations
// row: decrypt -> JSON.parse -> zod (§3.5) -> provider instance. Kept free
// of any db import so the resolution matrix is unit-testable without
// DATABASE_URL; resolve.ts adds the site_integrations lookup on top.
//
// Config failures are LOUD and structured (`integration_config_*`): a row
// that exists but cannot be decrypted/parsed must never silently fall back
// to legacy creds — that would send from the wrong account and hide the
// corruption.

import { decrypt } from '@/lib/crypto';
import { parseConfig, type CloudflareEmailConfig, type ResendEmailConfig } from '../config-schemas';
import type { EmailProvider } from '../types';
import { CloudflareEmailProvider } from './cloudflare';
import { ResendEmailProvider } from './resend';

// The row shape the factory consumes — isolated from Drizzle so tests drive
// it without a database.
export type EmailIntegrationRow = {
  provider: string;
  encryptedConfig: string | null;
  ciphertextKeyId?: string | null;
};

// Throws string-coded Errors (`integration_config_*`) on any failure; never
// returns null for an existing row (see file head).
export function emailProviderFromRow(row: EmailIntegrationRow): EmailProvider {
  if (!row.encryptedConfig) {
    throw new Error(`integration_config_missing: ${row.provider}`);
  }
  const plaintext = decrypt(row.encryptedConfig, row.ciphertextKeyId);
  if (!plaintext) {
    throw new Error(`integration_config_decrypt_failed: ${row.provider}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(plaintext);
  } catch {
    throw new Error(`integration_config_invalid_json: ${row.provider}`);
  }
  const config = parseConfig(row.provider, raw); // throws integration_config_invalid / unknown_provider
  switch (row.provider) {
    case 'resend':
      return new ResendEmailProvider(config as ResendEmailConfig);
    case 'cloudflare_email':
      return new CloudflareEmailProvider(config as CloudflareEmailConfig);
    default:
      throw new Error(`integration_config_unknown_provider: ${row.provider}`);
  }
}
