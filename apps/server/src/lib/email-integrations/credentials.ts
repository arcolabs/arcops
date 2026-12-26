import { decrypt, encrypt } from '@/lib/crypto';
import type {
  EmailCredentialBundle,
  EmailWebhookCredentialBundle,
  PreviousEmailWebhookSecret,
} from './contracts';
import { EmailIntegrationError } from './contracts';

export function encryptEmailCredentials(bundle: EmailCredentialBundle): string {
  const ciphertext = encrypt(JSON.stringify(bundle));
  if (!ciphertext) {
    throw new EmailIntegrationError(
      'credential_encrypt_failed',
      'Provider credentials could not be encrypted.',
      500,
    );
  }
  return ciphertext;
}

export function encryptEmailWebhookCredentials(bundle: EmailWebhookCredentialBundle): string {
  const ciphertext = encrypt(JSON.stringify(bundle));
  if (!ciphertext) {
    throw new EmailIntegrationError(
      'credential_encrypt_failed',
      'Provider webhook credentials could not be encrypted.',
      500,
    );
  }
  return ciphertext;
}

function parseCredentialJson(
  ciphertext: string | null,
  ciphertextKeyId?: string | null,
): Record<string, unknown> {
  const plaintext = decrypt(ciphertext, ciphertextKeyId);
  if (!plaintext) {
    throw new EmailIntegrationError(
      'credential_decrypt_failed',
      'Provider credentials could not be decrypted.',
      500,
    );
  }
  try {
    const parsed = JSON.parse(plaintext) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('invalid bundle');
    return parsed as Record<string, unknown>;
  } catch {
    throw new EmailIntegrationError(
      'credential_bundle_invalid',
      'Provider credentials have an invalid format.',
      500,
    );
  }
}

function credentialString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function validCredentialScopes(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 50 &&
    new Set(value).size === value.length &&
    value.every((scope) => credentialString(scope, 200))
  );
}

function previousWebhookSecrets(value: unknown): PreviousEmailWebhookSecret[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5) return null;
  const secrets: PreviousEmailWebhookSecret[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (
      !credentialString(record.signingSecret, 16_384) ||
      !credentialString(record.expiresAt, 100) ||
      Number.isNaN(Date.parse(record.expiresAt)) ||
      (record.webhookId !== undefined && !credentialString(record.webhookId, 200))
    )
      return null;
    secrets.push({
      ...(record.webhookId ? { webhookId: record.webhookId as string } : {}),
      signingSecret: record.signingSecret,
      expiresAt: record.expiresAt,
    });
  }
  return secrets;
}

export function decryptEmailCredentials(
  ciphertext: string | null,
  ciphertextKeyId?: string | null,
): EmailCredentialBundle {
  const parsed = parseCredentialJson(ciphertext, ciphertextKeyId) as Partial<EmailCredentialBundle>;
  try {
    if (!credentialString(parsed.accessToken, 16_384)) {
      throw new Error('missing access token');
    }
    if (
      !credentialString(parsed.tokenType, 100) ||
      parsed.tokenType.toLowerCase() !== 'bearer' ||
      !validCredentialScopes(parsed.scope)
    ) {
      throw new Error('invalid scope');
    }
    if (parsed.refreshToken !== undefined && !credentialString(parsed.refreshToken, 16_384)) {
      throw new Error('invalid refresh token');
    }
    if (
      parsed.expiresAt !== undefined &&
      (!credentialString(parsed.expiresAt, 100) || Number.isNaN(Date.parse(parsed.expiresAt)))
    )
      throw new Error('invalid expiry');
    if (parsed.webhookId !== undefined && !credentialString(parsed.webhookId, 200)) {
      throw new Error('invalid webhook id');
    }
    if (
      parsed.webhookSigningSecret !== undefined &&
      !credentialString(parsed.webhookSigningSecret, 16_384)
    )
      throw new Error('invalid webhook secret');
    if (parsed.accountId !== undefined && !credentialString(parsed.accountId, 100)) {
      throw new Error('invalid account id');
    }
    if (previousWebhookSecrets(parsed.previousWebhookSecrets) === null) {
      throw new Error('invalid previous webhook secrets');
    }
    return parsed as EmailCredentialBundle;
  } catch {
    throw new EmailIntegrationError(
      'credential_bundle_invalid',
      'Provider credentials have an invalid format.',
      500,
    );
  }
}

export function decryptEmailWebhookCredentials(
  ciphertext: string | null,
  ciphertextKeyId?: string | null,
): Partial<
  Pick<
    EmailWebhookCredentialBundle,
    'webhookId' | 'webhookSigningSecret' | 'previousWebhookSecrets'
  >
> {
  const parsed = parseCredentialJson(ciphertext, ciphertextKeyId);
  const previous = previousWebhookSecrets(parsed.previousWebhookSecrets);
  if (previous === null) {
    throw new EmailIntegrationError(
      'credential_bundle_invalid',
      'Provider credentials have an invalid format.',
      500,
    );
  }
  return {
    ...(credentialString(parsed.webhookId, 200) ? { webhookId: parsed.webhookId } : {}),
    ...(credentialString(parsed.webhookSigningSecret, 16_384)
      ? { webhookSigningSecret: parsed.webhookSigningSecret }
      : {}),
    ...(previous.length > 0 ? { previousWebhookSecrets: previous } : {}),
  };
}
