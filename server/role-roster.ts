import type { DiscordMember } from './contracts.js';
import { CountMisfit, DiscordFailure } from './discord/failures.js';
import { isDiscordId } from './discord/ids.js';
import type { DiscordId, Time } from './http/answers.js';

const PAGE = 1000;
const MOST = 10_000;

/** Left out, empty and null all mean that there is none. Any other type is a damaged answer. */
function label(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new DiscordFailure('unexpected');
  return value;
}

function joinDate(value: unknown): Time | null {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value) ||
    Number.isNaN(Date.parse(value))
  )
    return null;
  return new Date(value).toISOString();
}

// Validate the wire representation. discord.js's cache can represent omitted
// roles as an empty set, which is unsafe evidence for withdrawing access.
// A bot is only told by its ID: nothing else about it is used, so nothing else is checked.
export function parseRoleMember(
  value: unknown,
): { id: DiscordId; member: DiscordMember } | { id: DiscordId; member: null } {
  const row = value as {
    user?: { id?: unknown; username?: unknown; global_name?: unknown; bot?: unknown };
    nick?: unknown;
    roles?: unknown;
    joined_at?: unknown;
  } | null;
  const u = row?.user;
  if (!isDiscordId(u?.id) || (u.bot !== undefined && typeof u.bot !== 'boolean'))
    throw new DiscordFailure('unexpected');
  if (u.bot) return { id: u.id, member: null };
  if (
    typeof u.username !== 'string' ||
    !u.username.trim() ||
    u.username.length > 32 ||
    /\p{C}/u.test(u.username) ||
    !Array.isArray(row?.roles) ||
    row.roles.length > 250 ||
    !row.roles.every(isDiscordId) ||
    new Set(row.roles).size !== row.roles.length
  )
    throw new DiscordFailure('unexpected');
  return {
    id: u.id,
    member: {
      discord_id: u.id,
      name: u.username,
      nickname: label(row.nick),
      display_name: label(u.global_name),
      joined_at: joinDate(row.joined_at),
      roles: row.roles,
    },
  };
}

/**
 * Every human member, or a `DiscordFailure`. Never a part of the list: `count` is what Discord says
 * the number of members is, and the pages must hold exactly that many, in order.
 */
export async function readRoleRoster(
  count: () => number,
  page: (after: string, limit: number) => Promise<unknown>,
): Promise<DiscordMember[]> {
  const expected = count();
  if (!Number.isSafeInteger(expected) || expected < 1) throw new CountMisfit();
  // DECISION: more members than this app reads is `unexpected`, because Discord did answer.
  if (expected > MOST) throw new DiscordFailure('unexpected');
  const members: DiscordMember[] = [];
  let cursor: DiscordId | '0' = '0',
    total = 0;
  for (;;) {
    const rows = await page(cursor, PAGE);
    if (!Array.isArray(rows) || rows.length > PAGE) throw new DiscordFailure('unexpected');
    // Somebody joined or left meanwhile. The count itself may well be right.
    if (count() !== expected) throw new DiscordFailure('discord_offline');
    for (const value of rows) {
      const { id, member } = parseRoleMember(value);
      if (BigInt(id) <= BigInt(cursor)) throw new DiscordFailure('discord_offline');
      if (++total > expected) throw new CountMisfit();
      cursor = id;
      if (member) members.push(member);
    }
    if (rows.length < PAGE) break;
  }
  if (total !== expected) throw new CountMisfit();
  return members;
}
