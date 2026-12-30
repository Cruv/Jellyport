import { expect, it } from 'vitest';
import { SecretCipher } from '../server/crypto.js';
import { startupFailureDetail } from '../server/startup.js';

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected an error.');
}

it('explains a damaged key thrown by the real cipher', () => {
  expect(startupFailureDetail(thrown(() => new SecretCipher('damaged')))).toBe(
    'The encryption key is invalid. Restore the original jellyport-1.key from backup.',
  );
});

it('explains a key that does not fit the saved data, thrown by the real cipher', () => {
  const saved = new SecretCipher(key(1)).encrypt({ saved: true });
  expect(startupFailureDetail(thrown(() => new SecretCipher(key(2)).decrypt(saved)))).toBe(
    'Saved secrets could not be decrypted. Restore the matching jellyport-1.db and jellyport-1.key from backup.',
  );
});
