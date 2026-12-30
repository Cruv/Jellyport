import type { DiscordId } from '../http/answers.js';

/**
 * The one place where a value that Discord gave becomes a `DiscordId`. Discord IDs are text over the
 * full 64-bit range: a JavaScript number cannot hold one, and no other spelling of one is accepted.
 */
export const isDiscordId = (value: unknown): value is DiscordId =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) < 2n ** 64n;
