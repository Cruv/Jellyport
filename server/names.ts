/**
 * The name rule for an account (D of docs/rewrite/design/04-architecture.md), the old
 * `validateUsername`. One place, so that the gate, the owner's answers and the making of accounts
 * cannot disagree about a name. Never shortened or trimmed: a name that does not pass is refused.
 */
export const validName = (name: string): boolean =>
  name !== '' && name === name.trim() && [...name].length <= 64 && !/[\p{Cc}\\/<>]/u.test(name);

/** Jellyfin writes one ID with and without dashes. Used only where "the same" protects more. */
export const plainId = (id: string): string => id.replaceAll('-', '').toLowerCase();
