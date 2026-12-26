import { afterEach, describe, expect, test } from 'bun:test';

import {
  canonicalCiphertextKeyId,
  currentCiphertextKeyId,
  decryptDetailed,
  encrypt,
  encryptSlot,
  resetCryptoForTests,
} from './crypto';
import { CIPHERTEXT_SLOTS } from './crypto-slots';

const ORIGINAL_ENV = {
  ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  ENCRYPTION_KEY_ID: process.env.ENCRYPTION_KEY_ID,
  ENCRYPTION_KEYRING_JSON: process.env.ENCRYPTION_KEYRING_JSON,
  NODE_ENV: process.env.NODE_ENV,
};
const KEY_OLD = '11'.repeat(32);
const KEY_NEW = '22'.repeat(32);

function restoreEnv() {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetCryptoForTests();
}

afterEach(restoreEnv);

describe('crypto keyring', () => {
  test('inventory names every slot exactly once', () => {
    expect(CIPHERTEXT_SLOTS).toHaveLength(21);
    expect(new Set(CIPHERTEXT_SLOTS.map((slot) => slot.slotName)).size).toBe(
      CIPHERTEXT_SLOTS.length,
    );
    for (const slot of CIPHERTEXT_SLOTS) {
      expect(slot.tableName).toMatch(/^[a-z_]+$/);
      expect(slot.primaryKeyColumn).toMatch(/^[a-z_]+$/);
      expect(slot.ciphertextColumn).toMatch(/^[a-z_]+$/);
      expect(slot.keyIdColumn).toBeTruthy();
      expect(slot.versionColumn).toBeTruthy();
    }
  });

  test('writes a rollback-compatible slot and records its writer id', () => {
    process.env.ENCRYPTION_KEY = KEY_NEW;
    process.env.ENCRYPTION_KEY_ID = 'new';
    resetCryptoForTests();

    const slot = encryptSlot('secret-value');
    expect(slot.ciphertext).not.toMatch(/^arcops1\./);
    expect(slot.ciphertextKeyId).toBe('new');
    expect(slot.credentialVersion).toBe(1);
    expect(currentCiphertextKeyId()).toBe('new');
    expect(decryptDetailed(slot.ciphertext, slot.ciphertextKeyId)).toEqual({
      ok: true,
      value: 'secret-value',
      keyId: 'new',
    });
  });

  test('reads the legacy envelope compatibility path when a key id contains dots', () => {
    process.env.ENCRYPTION_KEY = KEY_NEW;
    process.env.ENCRYPTION_KEY_ID = 'prod.v2';
    resetCryptoForTests();
    const body = encrypt('enveloped-value')!;
    expect(decryptDetailed(`arcops1.prod.v2.${body}`, 'prod.v2')).toEqual({
      ok: true,
      value: 'enveloped-value',
      keyId: 'prod.v2',
    });
  });

  test('reads old and new writers during a rotation window', () => {
    process.env.ENCRYPTION_KEY = KEY_OLD;
    process.env.ENCRYPTION_KEY_ID = 'old';
    resetCryptoForTests();
    const oldCiphertext = encrypt('old-value');
    expect(oldCiphertext).toBeTruthy();

    process.env.ENCRYPTION_KEY = KEY_NEW;
    process.env.ENCRYPTION_KEY_ID = 'new';
    process.env.ENCRYPTION_KEYRING_JSON = JSON.stringify({ old: KEY_OLD });
    resetCryptoForTests();
    expect(decryptDetailed(oldCiphertext, 'old')).toEqual({
      ok: true,
      value: 'old-value',
      keyId: 'old',
    });
    expect(decryptDetailed('arcops1.old.invalid', 'old')).toEqual({
      ok: false,
      code: 'crypto_decrypt_failed',
    });

    const newCiphertext = encrypt('new-value');
    expect(decryptDetailed(newCiphertext, 'new')).toEqual({
      ok: true,
      value: 'new-value',
      keyId: 'new',
    });
    expect(canonicalCiphertextKeyId('old')).toBe('old');

    process.env.ENCRYPTION_KEYRING_JSON = '{}';
    resetCryptoForTests();
    expect(decryptDetailed(oldCiphertext, 'old')).toEqual({
      ok: false,
      code: 'crypto_key_missing',
    });
  });
});
