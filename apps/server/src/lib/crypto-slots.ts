/**
 * The one inventory of independently rewritable ciphertext slots.
 *
 * Keep this list boring and declarative. The read-only inventory and the
 * re-encryption worker both consume it so a newly added credential column
 * cannot be silently omitted from either the migration gate or rotation.
 * Identifiers are static source-controlled SQL identifiers; values are always
 * bound as parameters by the consumers.
 */
export type CiphertextSlotDescriptor = {
  slotName: string;
  /** Test-only schema override; production descriptors use the service schema. */
  schemaName?: string;
  tableName: string;
  primaryKeyColumn: string;
  ciphertextColumn: string;
  keyIdColumn: string;
  versionColumn: string;
  /** Optional static predicate, e.g. a known app_settings key. */
  whereSql?: string;
};

export const CIPHERTEXT_SLOTS: readonly CiphertextSlotDescriptor[] = [
  {
    slotName: 'app_settings.gsc_client_id',
    tableName: 'app_settings',
    primaryKeyColumn: 'key',
    ciphertextColumn: 'value',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
    whereSql: "key = 'gsc_client_id'",
  },
  {
    slotName: 'app_settings.gsc_client_secret',
    tableName: 'app_settings',
    primaryKeyColumn: 'key',
    ciphertextColumn: 'value',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
    whereSql: "key = 'gsc_client_secret'",
  },
  {
    slotName: 'app_settings.bing_client_id',
    tableName: 'app_settings',
    primaryKeyColumn: 'key',
    ciphertextColumn: 'value',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
    whereSql: "key = 'bing_client_id'",
  },
  {
    slotName: 'app_settings.bing_client_secret',
    tableName: 'app_settings',
    primaryKeyColumn: 'key',
    ciphertextColumn: 'value',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
    whereSql: "key = 'bing_client_secret'",
  },
  {
    slotName: 'sites.stripe_secret_key',
    tableName: 'sites',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'stripe_secret_key',
    keyIdColumn: 'stripe_secret_key_ciphertext_key_id',
    versionColumn: 'stripe_secret_key_credential_version',
  },
  {
    slotName: 'sites.stripe_webhook_secret',
    tableName: 'sites',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'stripe_webhook_secret',
    keyIdColumn: 'stripe_webhook_secret_ciphertext_key_id',
    versionColumn: 'stripe_webhook_secret_credential_version',
  },
  {
    slotName: 'sites.lark_webhook_url',
    tableName: 'sites',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'lark_webhook_url',
    keyIdColumn: 'lark_webhook_url_ciphertext_key_id',
    versionColumn: 'lark_webhook_url_credential_version',
  },
  {
    slotName: 'sites.cf_email_token_encrypted',
    tableName: 'sites',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'cf_email_token_encrypted',
    keyIdColumn: 'cf_email_token_ciphertext_key_id',
    versionColumn: 'cf_email_token_credential_version',
  },
  {
    slotName: 'gsc_workspace_connections.encrypted_refresh_token',
    tableName: 'gsc_workspace_connections',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_refresh_token',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'gsc_connections.refresh_token',
    tableName: 'gsc_connections',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'refresh_token',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'gsc_site_connections.refresh_token',
    tableName: 'gsc_site_connections',
    primaryKeyColumn: 'site_id',
    ciphertextColumn: 'refresh_token',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'email_provider_connections.encrypted_credentials',
    tableName: 'email_provider_connections',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_credentials',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'email_oauth_sessions.encrypted_code_verifier',
    tableName: 'email_oauth_sessions',
    primaryKeyColumn: 'state_hash',
    ciphertextColumn: 'encrypted_code_verifier',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'bing_provider_connections.encrypted_credentials',
    tableName: 'bing_provider_connections',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_credentials',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'bing_oauth_sessions.encrypted_code_verifier',
    tableName: 'bing_oauth_sessions',
    primaryKeyColumn: 'state_hash',
    ciphertextColumn: 'encrypted_code_verifier',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'yandex_provider_connections.encrypted_credentials',
    tableName: 'yandex_provider_connections',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_credentials',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'indexnow_site_credentials.encrypted_key',
    tableName: 'indexnow_site_credentials',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_key',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'site_integrations.encrypted_config',
    tableName: 'site_integrations',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_config',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'stripe_provider_connections.encrypted_api_token',
    tableName: 'stripe_provider_connections',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_api_token',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'stripe_site_bindings.encrypted_webhook_secret',
    tableName: 'stripe_site_bindings',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_webhook_secret',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
  {
    slotName: 'notification_endpoints.encrypted_config',
    tableName: 'notification_endpoints',
    primaryKeyColumn: 'id',
    ciphertextColumn: 'encrypted_config',
    keyIdColumn: 'ciphertext_key_id',
    versionColumn: 'credential_version',
  },
] as const;

export function ciphertextSlotDescriptor(slotName: string): CiphertextSlotDescriptor {
  const descriptor = CIPHERTEXT_SLOTS.find((slot) => slot.slotName === slotName);
  if (!descriptor) throw new Error(`Unknown ciphertext slot: ${slotName}`);
  return descriptor;
}
