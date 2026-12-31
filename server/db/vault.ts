import type { Encrypted } from '../contracts.js';
import type { SecretCipher } from '../crypto.js';

/** A rule of the records was broken by the caller, or a row is damaged. Never holds any data. */
export class RecordsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecordsError';
  }
}

/**
 * Every `encrypted` column. A value is sealed together with its place, so that a row copied to
 * another key is an error and is never read as somebody else's.
 */
export class Vault {
  constructor(private readonly cipher: SecretCipher) {}

  seal<T>(place: string, value: T): Encrypted<T> {
    return this.cipher.encrypt({ place, value }) as Uint8Array as Encrypted<T>;
  }

  open<T>(place: string, sealed: Uint8Array): T {
    const held = this.cipher.decrypt<{ place?: unknown; value: T } | null>(sealed);
    if (held?.place !== place)
      throw new RecordsError('An encrypted record does not belong to its row.');
    return held.value;
  }
}

/** Where each encrypted value belongs. */
export const place = {
  setting: (name: string) => `settings/${name}`,
  step: (key: { work_id: number; n: number; attempt: number }) =>
    `steps/${key.work_id}/${key.n}/${key.attempt}`,
  login: (account: number) => `logins/${account}`,
  savedState: (name: string) => `saved_state/${name}`,
};

const SECRET_NAMES = new Set(['password', 'key', 'token', 'encrypted', 'login']);

/**
 * A readable JSON column (C). The types leave no room for a secret (`NoSecret`); this is the last
 * line behind them.
 */
export function readableJson(value: unknown): string {
  return JSON.stringify(value, (name, inner: unknown) => {
    if (SECRET_NAMES.has(name) && inner !== null && inner !== undefined)
      throw new RecordsError('A readable column cannot hold a password, key or token.');
    return inner;
  });
}
