import { expect, it } from 'vitest';
import { SecretCipher } from '../server/crypto.js';

const key = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
// Produced with Python cryptography.fernet, not with this implementation.
const legacy =
  'gAAAAABqxrBaaTHcaSoXTnxgaTOaboJ723_OwCCRMu-D57xi5pO-CJOsNhqPhOS3yxbXa15QwYGT21have55lAJrUSrPyYh2DmnsHeZo6iK634TxEYW1W3Eg5zKEsLI0gSVkGtFmHLNDmVn8WOzoB84-sVYNryMOTQ==';
const REFUSED =
  'Saved Jellyport secrets could not be decrypted. Restore the matching database and secret.key.';

it('decrypts a record written by the original Python application', () => {
  expect(new SecretCipher(key).decrypt(legacy)).toEqual({
    emby_api_key: 'legacy-test-key',
    discord_enabled: false,
  });
});

it('refuses changed data and another key with one fixed error', () => {
  const token = Buffer.from(legacy, 'base64url');
  token[30]! ^= 1;
  const other = new SecretCipher(Buffer.alloc(32, 9).toString('base64url'));
  expect(() => new SecretCipher(key).decrypt(token.toString('base64url'))).toThrow(
    new Error(REFUSED),
  );
  expect(() => other.decrypt(legacy)).toThrow(new Error(REFUSED));
});

it.each(['', 'invalid!', Buffer.alloc(10).toString('base64url'), legacy.slice(0, -20)])(
  'refuses input that is no encrypted record: %j',
  (input) => {
    expect(() => new SecretCipher(key).decrypt(input)).toThrow(new Error(REFUSED));
  },
);
