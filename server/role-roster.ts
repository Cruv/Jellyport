import { ServiceError } from './errors.js';

export interface RosterMember {
  id: string;
  username: string;
  roles: string[];
}

const invalid = () =>
  new ServiceError('Refresh Discord members. The list was incomplete or could not be verified.');
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id) && BigInt(id) < 2n ** 64n;

// Validate the wire representation. discord.js's cache can represent omitted
// roles as an empty set, which is unsafe evidence for withdrawing access.
export function parseRoleMember(value: unknown) {
  const row = value as {
    user?: { id?: string; username?: string; bot?: boolean };
    roles?: string[];
    joined_at?: string;
  };
  const u = row?.user;
  if (
    !validId(u?.id) ||
    typeof u.username !== 'string' ||
    !u.username.trim() ||
    u.username.length > 32 ||
    /\p{C}/u.test(u.username) ||
    (u.bot !== undefined && typeof u.bot !== 'boolean') ||
    !Array.isArray(row.roles) ||
    row.roles.length > 250 ||
    !row.roles.every(validId) ||
    new Set(row.roles).size !== row.roles.length
  )
    throw invalid();
  return { id: u.id, username: u.username, roles: row.roles, bot: u.bot === true };
}
export async function readRoleRoster(
  count: () => number,
  page: (after: string, limit: number) => Promise<unknown>,
) {
  const expected = count();
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > 10000) throw invalid();
  const members: RosterMember[] = [];
  let cursor = '0',
    total = 0;
  for (;;) {
    const rows = await page(cursor, 1000);
    if (!Array.isArray(rows) || rows.length > 1000 || count() !== expected) throw invalid();
    for (const value of rows) {
      const { bot, ...member } = parseRoleMember(value);
      if (BigInt(member.id) <= BigInt(cursor) || ++total > expected) throw invalid();
      cursor = member.id;
      if (!bot) members.push(member);
    }
    if (rows.length < 1000) break;
  }
  if (total !== expected) throw invalid();
  return members;
}
