import { expect, it } from 'vitest';
import { isDiscordId } from '../server/discord/ids.js';
import { parseRoleMember, readRoleRoster } from '../server/role-roster.js';

const row = (n: number | string, changes: object = {}, user: object = {}) => ({
  user: { id: String(n), username: 'mate' + n, ...user },
  nick: null,
  roles: [] as string[],
  joined_at: '2026-02-15T00:00:00.000000+00:00',
  ...changes,
});
/** Pages as Discord cuts them: by ID, after the last one that was given. */
const pages =
  (rows: ReturnType<typeof row>[]) =>
  async (after: string, limit: number): Promise<unknown> =>
    rows.filter((r) => BigInt(r.user.id) > BigInt(after)).slice(0, limit);
const many = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1));
const code = (code: string) => expect.objectContaining({ code, message: code });

it('takes only canonical text over the full 64-bit range as an ID', () => {
  expect(isDiscordId('18446744073709551615')).toBe(true);
  for (const wrong of [
    '18446744073709551616',
    '0',
    '007',
    '-1',
    '1e3',
    ' 5',
    '',
    5,
    5n,
    true,
    null,
  ])
    expect(isDiscordId(wrong)).toBe(false);
});

it('accepts exactly 10,000 members and refuses more instead of cutting them off', async () => {
  expect(await readRoleRoster(() => 10_000, pages(many(10_000)))).toHaveLength(10_000);
  await expect(readRoleRoster(() => 10_001, pages(many(10_001)))).rejects.toEqual(
    code('unexpected'),
  );
});

it('counts bots but leaves them out, whatever they are called', async () => {
  // Names of bots can be longer than a member's, and hold characters that a member's cannot.
  const rows = [
    row(1),
    row(2, {}, { bot: true, username: 'crew\u200dbot' }),
    row(3),
    row(4, {}, { bot: true, username: '\u{1f980}'.repeat(17) }),
  ];
  const members = await readRoleRoster(() => 4, pages(rows));
  expect(members.map((m) => m.discord_id)).toEqual(['1', '3']);
});

it.each([
  ['short', 3, [row(1), row(2)]],
  ['too long', 1, [row(1), row(2)]],
  ['holding somebody twice', 3, [row(1), row(2), row(2)]],
  ['out of order', 2, [row(2), row(1)]],
  ['empty', 0, []],
])('refuses a list that is %s', async (_case, count, rows) => {
  await expect(
    readRoleRoster(
      () => count,
      async () => rows,
    ),
  ).rejects.toEqual(code('discord_offline'));
});

it('refuses a list whose count changes between two pages, or a page that repeats', async () => {
  const rows = many(1001);
  let count = 1001;
  const drifting = async (after: string, limit: number) => {
    if (after !== '0') count = 1002;
    return pages(rows)(after, limit);
  };
  await expect(readRoleRoster(() => count, drifting)).rejects.toEqual(code('discord_offline'));
  await expect(
    readRoleRoster(
      () => 2000,
      async () => rows.slice(0, 1000),
    ),
  ).rejects.toEqual(code('discord_offline'));
});

it.each([
  ['no user', { user: undefined }],
  ['roles left out', { roles: undefined }],
  ['a role that is no ID', { roles: ['invalid'] }],
  ['a role twice', { roles: ['5', '5'] }],
  ['a number as ID', { user: { id: 5, username: 'mate' } }],
  ['no username', { user: { id: '5' } }],
  ['a control character in the username', { user: { id: '5', username: 'a\nb' } }],
  ['an unclear bot mark', { user: { id: '5', username: 'mate', bot: 'no' } }],
  ['a nickname that is no text', { nick: 5 }],
])('refuses the whole list for one member with %s', async (_case, changes) => {
  const rows = [row(1), { ...row(5), ...changes }];
  await expect(
    readRoleRoster(
      () => 2,
      async () => rows,
    ),
  ).rejects.toEqual(code('unexpected'));
  for (const damaged of [null, 'text', []])
    expect(() => parseRoleMember(damaged)).toThrow('unexpected');
});

it('returns the join date only when there is a valid one', () => {
  const joined = (joined_at: unknown) => parseRoleMember(row(5, { joined_at })).member?.joined_at;
  expect(joined('2026-02-15T10:20:30.123456+00:00')).toBe('2026-02-15T10:20:30.123Z');
  expect(joined('2026-02-15T10:20:30+02:00')).toBe('2026-02-15T08:20:30.000Z');
  for (const wrong of [
    undefined,
    null,
    '',
    'yesterday',
    '2026-02-15',
    '2026-13-45T10:20:30Z',
    1e12,
  ])
    expect(joined(wrong)).toBeNull();
});

it('keeps the three names apart', () => {
  const { member } = parseRoleMember(row(5, { nick: 'Nick' }, { global_name: 'Display' }));
  expect(member).toMatchObject({ name: 'mate5', nickname: 'Nick', display_name: 'Display' });
  expect(parseRoleMember(row(5)).member).toMatchObject({ nickname: null, display_name: null });
});
