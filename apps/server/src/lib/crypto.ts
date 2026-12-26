import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { operationalHealth } from '@/server/operational-health';

const KEY_PATH = path.join(
  path.dirname(process.env.DATABASE_PATH || './data/analytics.db'),
  '.appkey',
);
const ENVELOPE_PREFIX = 'arcops1';
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX_KEY_PATTERN = /^[0-9a-f]{64}$/i;

export type CryptoFailureCode = 'crypto_key_missing' | 'crypto_decrypt_failed';

export type DecryptResult =
  | { ok: true; value: string; keyId: string }
  | { ok: false; code: CryptoFailureCode };

export type CryptoFailureSnapshot = {
  missingKey: number;
  decryptFailed: number;
};

type Keyring = ReadonlyMap<string, Buffer>;

let cachedKeyring: Keyring | undefined;
let cachedWriterKeyId: string | undefined;
let failureCounts: CryptoFailureSnapshot = { missingKey: 0, decryptFailed: 0 };

operationalHealth.register({ name: 'crypto-keyring', kind: 'best_effort_sink' });

function validateKeyId(keyId: string): string {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error(
      'ENCRYPTION_KEY_ID must contain only ASCII letters, numbers, dot, underscore, or hyphen',
    );
  }
  return keyId;
}

function parseHexKey(value: string, label: string): Buffer {
  const normalized = value.trim().toLowerCase();
  if (!HEX_KEY_PATTERN.test(normalized)) {
    throw new Error(`${label} must be 64 hex chars (32 bytes)`);
  }
  return Buffer.from(normalized, 'hex');
}

function stableKeyId(key: Buffer): string {
  // This is an identifier, not a secret. It lets a migration label legacy
  // ciphertext after a successful round-trip without pretending that the
  // mutable ENCRYPTION_KEY env var name is an immutable key identity.
  return `key-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

function loadKeyring(): { keyring: Keyring; writerKeyId: string } {
  const entries = new Map<string, Buffer>();
  const keyringJson = process.env.ENCRYPTION_KEYRING_JSON?.trim();
  if (keyringJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(keyringJson);
    } catch {
      throw new Error('ENCRYPTION_KEYRING_JSON must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('ENCRYPTION_KEYRING_JSON must be an object of key id to 64-hex key');
    }
    for (const [rawKeyId, rawValue] of Object.entries(parsed)) {
      const keyId = validateKeyId(rawKeyId);
      if (typeof rawValue !== 'string')
        throw new Error(`ENCRYPTION_KEYRING_JSON entry ${keyId} is not a string`);
      entries.set(keyId, parseHexKey(rawValue, `ENCRYPTION_KEYRING_JSON entry ${keyId}`));
    }
  }

  const envKey = process.env.ENCRYPTION_KEY?.trim();
  let defaultKeyId: string;
  if (envKey) {
    const parsed = parseHexKey(envKey, 'ENCRYPTION_KEY');
    const configuredId = process.env.ENCRYPTION_KEY_ID?.trim();
    defaultKeyId = validateKeyId(configuredId || stableKeyId(parsed));
    const existing = entries.get(defaultKeyId);
    if (existing && !crypto.timingSafeEqual(existing, parsed)) {
      throw new Error(
        `ENCRYPTION_KEY conflicts with ENCRYPTION_KEYRING_JSON entry ${defaultKeyId}`,
      );
    }
    entries.set(defaultKeyId, parsed);
    // Keep the two pre-keyring labels readable during the expand window. New
    // writes always use the stable/configured writer id above.
    const derivedId = stableKeyId(parsed);
    const derivedExisting = entries.get(derivedId);
    if (derivedExisting && !crypto.timingSafeEqual(derivedExisting, parsed)) {
      throw new Error(`ENCRYPTION_KEY conflicts with ENCRYPTION_KEYRING_JSON entry ${derivedId}`);
    }
    if (!derivedExisting) entries.set(derivedId, parsed);
    for (const legacyId of ['env', 'appkey']) {
      const legacyExisting = entries.get(legacyId);
      if (legacyExisting && !crypto.timingSafeEqual(legacyExisting, parsed)) {
        throw new Error(`ENCRYPTION_KEY conflicts with ENCRYPTION_KEYRING_JSON entry ${legacyId}`);
      }
      if (!legacyExisting) entries.set(legacyId, parsed);
    }
  } else {
    const configuredId = process.env.ENCRYPTION_KEY_ID?.trim();
    if (configuredId) {
      defaultKeyId = validateKeyId(configuredId);
      if (!entries.has(defaultKeyId)) {
        throw new Error(
          `ENCRYPTION_KEY_ID ${defaultKeyId} is not present in the configured keyring`,
        );
      }
    } else {
      try {
        const appKey = parseHexKey(fs.readFileSync(KEY_PATH, 'utf8'), '.appkey');
        defaultKeyId = stableKeyId(appKey);
        const existing = entries.get(defaultKeyId);
        if (existing && !crypto.timingSafeEqual(existing, appKey)) {
          throw new Error(`.appkey conflicts with ENCRYPTION_KEYRING_JSON entry ${defaultKeyId}`);
        }
        entries.set(defaultKeyId, appKey);
        const legacyExisting = entries.get('appkey');
        if (legacyExisting && !crypto.timingSafeEqual(legacyExisting, appKey)) {
          throw new Error('.appkey conflicts with ENCRYPTION_KEYRING_JSON entry appkey');
        }
        if (!legacyExisting) entries.set('appkey', appKey);
      } catch (error) {
        if (error instanceof Error && error.message.includes('conflicts with')) throw error;
        if (process.env.NODE_ENV === 'production') {
          throw new Error(
            'crypto: no ENCRYPTION_KEY env and no readable key file — refusing to generate a new key in production',
          );
        }
        const generated = crypto.randomBytes(32);
        fs.mkdirSync(path.dirname(KEY_PATH), { recursive: true });
        fs.writeFileSync(KEY_PATH, generated.toString('hex'), { mode: 0o600 });
        defaultKeyId = stableKeyId(generated);
        entries.set(defaultKeyId, generated);
      }
    }
  }

  if (entries.size === 0) throw new Error('crypto: keyring is empty');
  if (!entries.has(defaultKeyId)) {
    throw new Error(`ENCRYPTION_KEY_ID ${defaultKeyId} is not present in the configured keyring`);
  }
  return { keyring: entries, writerKeyId: defaultKeyId };
}

function config(): { keyring: Keyring; writerKeyId: string } {
  if (!cachedKeyring || !cachedWriterKeyId) {
    const loaded = loadKeyring();
    cachedKeyring = loaded.keyring;
    cachedWriterKeyId = loaded.writerKeyId;
  }
  return { keyring: cachedKeyring, writerKeyId: cachedWriterKeyId };
}

function recordFailure(code: CryptoFailureCode): void {
  failureCounts =
    code === 'crypto_key_missing'
      ? { ...failureCounts, missingKey: failureCounts.missingKey + 1 }
      : { ...failureCounts, decryptFailed: failureCounts.decryptFailed + 1 };
  operationalHealth.failure('crypto-keyring', code);
}

function recordSuccess(): void {
  operationalHealth.success('crypto-keyring');
}

function decodeEnvelope(payload: string): { keyId: string | null; encoded: string } {
  if (!payload.startsWith(`${ENVELOPE_PREFIX}.`)) return { keyId: null, encoded: payload };
  const remainder = payload.slice(ENVELOPE_PREFIX.length + 1);
  // The key id may itself contain dots; the AES body is base64 and therefore
  // never contains one, so the final separator is unambiguous.
  const separator = remainder.lastIndexOf('.');
  const keyId = separator > 0 ? remainder.slice(0, separator) : '';
  const encoded = separator > 0 ? remainder.slice(separator + 1) : '';
  if (!KEY_ID_PATTERN.test(keyId) || !encoded) {
    throw new Error('invalid encryption envelope');
  }
  return { keyId, encoded };
}

function decryptWithKey(payload: string, key: Buffer): string | null {
  const buf = Buffer.from(payload, 'base64');
  if (buf.length < 29) return null;
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

/** The key id used by new ciphertext writes. Safe to persist beside a slot. */
export function currentCiphertextKeyId(): string {
  return config().writerKeyId;
}

/** A non-secret inventory snapshot for diagnostics and migration verifiers. */
export function cryptoKeyringSnapshot(): { writerKeyId: string; readerKeyIds: string[] } {
  const { keyring, writerKeyId } = config();
  return { writerKeyId, readerKeyIds: [...keyring.keys()].sort() };
}

/**
 * Normalize the two pre-keyring labels when they point at the active writer.
 * This is used only by the metadata backfill; it never exposes key material.
 */
export function canonicalCiphertextKeyId(keyId: string): string {
  const { keyring, writerKeyId } = config();
  if (
    (keyId === 'env' || keyId === 'appkey') &&
    keyring.get(keyId) &&
    keyring.get(writerKeyId) &&
    crypto.timingSafeEqual(keyring.get(keyId)!, keyring.get(writerKeyId)!)
  ) {
    return writerKeyId;
  }
  return keyId;
}

export function cryptoFailureSnapshot(): CryptoFailureSnapshot {
  return { ...failureCounts };
}

/**
 * Read a ciphertext with an optional companion key id. The production wire
 * format remains the legacy unprefixed AES-GCM body so an older image can
 * still decrypt a value written during an expand/rollback window. The key id
 * lives in the companion metadata column; an experimental envelope is kept as
 * a read-only compatibility path for any data that may already contain one.
 */
export function decryptDetailed(
  payload: string | null | undefined,
  expectedKeyId?: string | null,
): DecryptResult {
  if (!payload) return { ok: false, code: 'crypto_decrypt_failed' };
  try {
    const { keyring } = config();
    const envelope = decodeEnvelope(payload);
    if (envelope.keyId && expectedKeyId && expectedKeyId !== envelope.keyId) {
      recordFailure('crypto_decrypt_failed');
      return { ok: false, code: 'crypto_decrypt_failed' };
    }
    // A recorded key id is authoritative. Trying unrelated readers when the
    // recorded key is absent would turn a missing-key incident into a generic
    // decrypt failure and would hide metadata/keyring drift. Only legacy rows
    // without a companion id may probe the configured readers.
    const candidateIds = envelope.keyId
      ? expectedKeyId && expectedKeyId !== envelope.keyId
        ? []
        : [envelope.keyId]
      : expectedKeyId
        ? [expectedKeyId]
        : [cachedWriterKeyId, ...keyring.keys()].filter(
            (value, index, all): value is string => Boolean(value) && all.indexOf(value) === index,
          );
    let sawKnownKey = false;
    for (const keyId of candidateIds) {
      const key = keyring.get(keyId);
      if (!key) continue;
      sawKnownKey = true;
      try {
        const plain = decryptWithKey(envelope.encoded, key);
        if (plain != null) {
          recordSuccess();
          return { ok: true, value: plain, keyId };
        }
      } catch {
        // Try the next reader for a legacy unprefixed ciphertext. An enveloped
        // payload has one authoritative key and falls through to failure below.
      }
      if (envelope.keyId) break;
    }
    const code: CryptoFailureCode = sawKnownKey ? 'crypto_decrypt_failed' : 'crypto_key_missing';
    recordFailure(code);
    return { ok: false, code };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const code: CryptoFailureCode =
      message.includes('no ENCRYPTION_KEY') ||
      message.includes('keyring is empty') ||
      message.includes('not present in the configured keyring')
        ? 'crypto_key_missing'
        : 'crypto_decrypt_failed';
    recordFailure(code);
    return { ok: false, code };
  }
}

export type EncryptedSlot = {
  ciphertext: string | null;
  ciphertextKeyId: string | null;
  credentialVersion: number;
};

/** Encrypt a single independently rewritable slot and its companion metadata. */
export function encryptSlot(
  plain: string | null | undefined,
  credentialVersion = 1,
): EncryptedSlot {
  const ciphertext = encrypt(plain);
  return {
    ciphertext,
    ciphertextKeyId: ciphertext ? currentCiphertextKeyId() : null,
    credentialVersion,
  };
}

/** Typed read for a slot; callers can preserve the fixed failure code. */
export function decryptSlot(
  payload: string | null | undefined,
  ciphertextKeyId?: string | null,
): DecryptResult {
  return decryptDetailed(payload, ciphertextKeyId);
}

export function encrypt(plain: string | null | undefined): string | null {
  if (plain == null || plain === '') return null;
  const { keyring, writerKeyId } = config();
  const key = keyring.get(writerKeyId);
  if (!key) throw new Error(`crypto: writer key ${writerKeyId} is not available`);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Keep the historical wire shape. Key identity is persisted in the slot's
  // companion column, which lets an old image read newly written ciphertext
  // during a code rollback while the keyring remains dual-readable.
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decrypt(
  payload: string | null | undefined,
  expectedKeyId?: string | null,
): string | null {
  const result = decryptDetailed(payload, expectedKeyId);
  return result.ok ? result.value : null;
}

/** Test/process reset; production code never calls this. */
export function resetCryptoForTests(): void {
  cachedKeyring = undefined;
  cachedWriterKeyId = undefined;
  failureCounts = { missingKey: 0, decryptFailed: 0 };
}
