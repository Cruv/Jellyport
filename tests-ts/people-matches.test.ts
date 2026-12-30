import { describe, expect, it } from 'vitest';
import type { Account, Person, RecordsView, Work } from '../server/contracts.js';
import type { DiscordId, Slot, Time } from '../server/http/answers.js';
import {
  matches,
  newcomer,
  unansweredAccounts,
  unfinishedMakes,
} from '../server/people/matches.js';
import {
  emby,
  embyId,
  jellyfin,
  jellyfinId,
  onEmby,
  onJellyfin,
  person,
  personId,
  plan,
  records,
} from './fixtures/people-records.js';

const JOINED = '2030-01-01T00:00:00.000Z';
const FIRST = '2030-01-10T00:00:00.000Z';
const AFTER_FIRST = '2030-01-20T00:00:00.000Z';
const NOW = '2030-02-01T00:00:00.000Z';
const HOURS = 60 * 60 * 1000;
const before = (ms: number): Time => new Date(Date.parse(NOW) - ms).toISOString();

const READ: RecordsView['readings'] = {
  discord: {
    service: 'discord',
    scope: 'scope',
    started_at: FIRST,
    finished_at: FIRST,
    baseline_at: FIRST,
    first_at: FIRST,
    code: null,
  },
  emby: null,
  jellyfin: null,
};

/** A member who was there before the first reading, with room for two accounts. */
const member = (id: number, name: string, change: Partial<Person> = {}) =>
  person({
    id: personId(id),
    discord_id: `member-${id}` as DiscordId,
    name,
    joined_at: JOINED,
    ...change,
  });
const notInDiscord = (id: number, name: string) =>
  member(id, name, { discord_id: null, in_server: false, keep: 'free', qualifies: false });

const NOBODYS = { person_id: null, slot: null, linked_by: null } as const;
const theirs = (id: number, slot: Slot = 1) =>
  ({ person_id: personId(id), slot, linked_by: 'owner' }) as const;
const onE = (id: number, name: string, change: object = NOBODYS) =>
  emby({ id: embyId(id), account_id: onEmby(`e-${id}`), name, ...change });
const onJ = (id: number, name: string, change: object = NOBODYS) =>
  jellyfin({
    id: jellyfinId(id),
    account_id: onJellyfin(`j-${id}`),
    name,
    copied_from: null,
    copied_at: null,
    copy_facts: null,
    ...change,
  });

const view = (people: Person[], accounts: Account[], change: Partial<RecordsView> = {}) =>
  records({ people, accounts, readings: READ, ...change });

/** The list in a short form: account, person, slot, reasons, date. */
function shown(
  from: RecordsView,
): Record<'group' | 'guesses' | 'several' | 'rest', readonly unknown[]> {
  const list = matches(from, NOW);
  return {
    group: list.same_name.map((m) => [m.account.id, m.person_id, m.slot]),
    guesses: list.guesses.map((g) => [
      g.account.id,
      g.person_id,
      g.slot,
      g.reasons.join(' '),
      ...(g.newcomer_since === null ? [] : [g.newcomer_since]),
    ]),
    several: list.fits_several.map((m) => [m.account.id, ...m.people]),
    rest: list.rest.map((account) => account.id),
  };
}
type Shown = Partial<ReturnType<typeof shown>>;
type Case = [title: string, from: RecordsView, expected: Shown];
const EMPTY = { group: [], guesses: [], several: [], rest: [] };
const check = (_: string, from: RecordsView, expected: Shown) =>
  expect(shown(from)).toEqual({ ...EMPTY, ...expected });

describe('the same-name group', () => {
  it.each<Case>([
    [
      'the very username, on both servers',
      view([member(1, 'river')], [onE(10, 'river'), onJ(20, 'river')]),
      {
        group: [
          [10, 1, 1],
          [20, 1, 1],
        ],
      },
    ],
    [
      'a name of digits is a name and no ID',
      view(
        [member(1, '123456789'), member(2, 'river')],
        [onE(10, '123456789'), onE(11, 'member-2')],
      ),
      { group: [[10, 1, 1]], rest: [11] },
    ],
    [
      'unusual signs, letter for letter',
      view([member(1, '__._')], [onE(10, '__._')]),
      { group: [[10, 1, 1]] },
    ],
    [
      'a member without a plan',
      view([member(1, 'river', { qualifies: false, plan: null })], [onE(10, 'river')]),
      { group: [[10, 1, 1]] },
    ],
    [
      'the other account of the same member is linked already',
      view([member(1, 'river')], [onE(10, 'river', theirs(1)), onJ(20, 'river')]),
      { group: [[20, 1, 1]] },
    ],
    [
      'a missing account of the same name on the same server does not count',
      view(
        [member(1, 'river')],
        [onE(10, 'river'), onE(11, 'river', { ...NOBODYS, missing_since: FIRST })],
      ),
      { group: [[10, 1, 1]] },
    ],
  ])('holds %s', check);

  it.each<[string, Partial<Person>]>([
    ['the nickname of another member', { nickname: 'river' }],
    ['the display name of another member', { display_name: 'River.' }],
    ['the nickname of somebody who left', { nickname: 'river', in_server: false }],
    ['the username of another member without its signs', { name: 'ri.ver' }],
  ])('loses an account whose name is also %s, and has it back without them', (_, other) => {
    const accounts = [onE(10, 'river'), onJ(20, 'river')];
    check('', view([member(1, 'river'), member(2, 'lake', other)], accounts), {
      several: [
        [10, 1, 2],
        [20, 1, 2],
      ],
    });
    const group = [
      [10, 1, 1],
      [20, 1, 1],
    ];
    check('', view([member(1, 'river'), member(2, 'lake')], accounts), { group });
    check('', view([member(1, 'river')], accounts), { group });
  });

  it.each<Case>([
    [
      'a letter-case difference',
      view([member(1, 'river')], [onE(10, 'River')]),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'a name that only looks the same in Unicode',
      view([member(1, 'river')], [onE(10, 'ｒiver')]),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'a name that is the same only when case is folded fully',
      view([member(1, 'strasse')], [onE(10, 'Straße')]),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'two members with one name',
      view([member(1, 'river'), member(2, 'river')], [onE(10, 'river')]),
      { several: [[10, 1, 2]] },
    ],
    [
      'two members whose names differ in letter case',
      view([member(1, 'river'), member(2, 'River')], [onE(10, 'river')]),
      { several: [[10, 1, 2]] },
    ],
    [
      'two accounts on one server that differ in letter case',
      view([member(1, 'river')], [onE(10, 'river'), onE(11, 'RIVER')]),
      {
        guesses: [
          [10, 1, 1, 'username_alike'],
          [11, 1, 2, 'username_alike'],
        ],
      },
    ],
    [
      'an administrator with the same name in another letter case',
      view(
        [member(1, 'river')],
        [onE(10, 'river'), onE(11, 'RIVER', { ...NOBODYS, protected: true })],
      ),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'slot 1 is taken by another account of theirs',
      view([member(1, 'river')], [onE(10, 'lake', theirs(1)), onE(11, 'river')]),
      { guesses: [[11, 1, 2, 'username_alike']] },
    ],
    [
      'slot 1 is taken by an account that is missing',
      view(
        [member(1, 'river')],
        [onE(10, 'x', { ...theirs(1), missing_since: FIRST }), onE(11, 'river')],
      ),
      { guesses: [[11, 1, 2, 'username_alike']] },
    ],
    [
      'every slot is taken',
      view(
        [member(1, 'river')],
        [
          onE(10, 'a', theirs(1)),
          onE(11, 'b', theirs(1, 2)),
          onE(12, 'c', theirs(1, 3)),
          onE(13, 'river'),
        ],
      ),
      { rest: [13] },
    ],
    [
      'the owner said it is not theirs',
      view([member(1, 'river')], [onE(10, 'river')], {
        not_theirs: [{ account_id: embyId(10), person_id: personId(1) }],
      }),
      { rest: [10] },
    ],
    [
      'the owner said that of the account with this name on the other server',
      view([member(1, 'river')], [onE(10, 'river'), onJ(20, 'river')], {
        not_theirs: [{ account_id: embyId(10), person_id: personId(1) }],
      }),
      { guesses: [[20, 1, 1, 'username_alike']], rest: [10] },
    ],
    [
      'the account with this name on the other server is somebody else’s',
      view(
        [member(1, 'river'), member(2, 'lake')],
        [onE(10, 'river', theirs(2)), onJ(20, 'river')],
      ),
      { guesses: [[20, 1, 1, 'username_alike']] },
    ],
    [
      'it belongs to somebody not in Discord',
      view(
        [member(1, 'river'), notInDiscord(2, 'river')],
        [onE(10, 'river', theirs(2)), onJ(20, 'river')],
      ),
      { several: [[20, 1, 2]] },
    ],
    [
      'two names that only look the same in Unicode',
      view([member(1, 'caf\u00e9')], [onE(10, 'caf\u00e9'), onE(11, 'cafe\u0301')]),
      {
        guesses: [
          [10, 1, 1, 'username_alike'],
          [11, 1, 2, 'username_alike'],
        ],
      },
    ],
    [
      'two members whose names only look the same in Unicode',
      view([member(1, 'river'), member(2, 'ｒiver')], [onE(10, 'river')]),
      { several: [[10, 1, 2]] },
    ],
    [
      'another member of that name, although the owner said it is not theirs',
      view([member(1, 'river'), member(2, 'River')], [onE(10, 'river')], {
        not_theirs: [{ account_id: embyId(10), person_id: personId(2) }],
      }),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'the member has left',
      view([member(1, 'river', { in_server: false })], [onE(10, 'river')]),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'somebody who left had this name too',
      view([member(1, 'river'), member(2, 'river', { in_server: false })], [onE(10, 'river')]),
      { several: [[10, 1, 2]] },
    ],
    [
      'a person who was added by name',
      view([notInDiscord(1, 'river')], [onE(10, 'river')]),
      { rest: [10] },
    ],
  ])('does not hold %s', check);
});

describe('a newcomer', () => {
  const cases: [string, Partial<Person>, Time | null][] = [
    ['joined after the first reading', { joined_at: AFTER_FIRST }, AFTER_FIRST],
    [
      'came back after it, with roles and plan as before',
      { joined_at: AFTER_FIRST, ever_qualified: true },
      AFTER_FIRST,
    ],
    ['took the username after it', { name_changed_at: AFTER_FIRST }, AFTER_FIRST],
    [
      'joined, and took the username later still',
      { joined_at: AFTER_FIRST, name_changed_at: NOW },
      NOW,
    ],
    [
      'took the username, and came back later still',
      { joined_at: NOW, name_changed_at: AFTER_FIRST },
      NOW,
    ],
    ['has no join date', { joined_at: null }, null],
    ['has a join date nobody can read', { joined_at: 'soon' }, null],
    [
      'has no join date and took the username',
      { joined_at: null, name_changed_at: AFTER_FIRST },
      AFTER_FIRST,
    ],
  ];
  it.each(cases)('who %s is only a guess with the date', (_, change, since) => {
    const from = view([member(1, 'river', change)], [onE(10, 'river'), onE(11, 'river_2')]);
    expect(matches(from, NOW)).toMatchObject({
      same_name: [],
      guesses: [
        {
          account: { id: 11 },
          slot: 2,
          reasons: ['numbered_name', 'newcomer'],
          newcomer_since: since,
        },
        {
          account: { id: 10 },
          slot: 1,
          reasons: ['username_alike', 'newcomer'],
          newcomer_since: since,
        },
      ],
      rest: [],
    });
  });

  it('who took the name of somebody who left, or who has it as nickname now, is no guess', () => {
    const taker = member(2, 'river', { name_changed_at: AFTER_FIRST });
    for (const older of [
      member(1, 'river', { in_server: false }),
      member(1, 'alice', { nickname: 'river' }),
      member(1, 'alice', { display_name: 'River' }),
    ])
      check('', view([older, taker], [onE(10, 'river')]), { several: [[10, 1, 2]] });
  });

  it('is who joined less than 24 hours ago, also before the first reading', () => {
    const late = { ...READ, discord: { ...READ.discord!, first_at: NOW } };
    const since = (ms: number) =>
      newcomer(member(1, 'river', { joined_at: before(ms) }), late, NOW);
    expect(since(24 * HOURS - 1)).toEqual({ since: before(24 * HOURS - 1) });
    expect(since(24 * HOURS)).toBeNull();
  });

  it('is nobody who joined or took the name at the first reading or before', () => {
    expect(newcomer(member(1, 'river', { joined_at: FIRST }), READ, NOW)).toBeNull();
    expect(newcomer(member(1, 'river', { name_changed_at: FIRST }), READ, NOW)).toBeNull();
    expect(newcomer(notInDiscord(1, 'river'), READ, NOW)).toBeNull();
  });

  it('is everybody while this Discord server was never read whole', () => {
    for (const discord of [null, { ...READ.discord!, first_at: null }])
      expect(newcomer(member(1, 'river'), { ...READ, discord }, NOW)).not.toBeNull();
  });
});

describe('a guess', () => {
  const FREE = { keep: 'free', qualifies: false, plan: null } as const;
  it.each<Case>([
    [
      'by the username without its signs',
      view([member(1, 'other.name')], [onE(10, 'Other_Name')]),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'by the nickname',
      view([member(1, 'river', { nickname: 'The Captain' })], [onE(10, 'thecaptain')]),
      { guesses: [[10, 1, 1, 'nickname_alike']] },
    ],
    [
      'by the display name, never in the group although it is the same',
      view([member(1, 'river', { display_name: 'sailor' })], [onE(10, 'sailor')]),
      { guesses: [[10, 1, 1, 'display_name_alike']] },
    ],
    [
      'with every reason there is',
      view([member(1, 'river', { nickname: 'RIVER', display_name: 'r.iver' })], [onE(10, 'River')]),
      { guesses: [[10, 1, 1, 'username_alike nickname_alike display_name_alike']] },
    ],
    [
      'for the lowest free slot on that server',
      view(
        [member(1, 'river', { nickname: 'boat' })],
        [onE(10, 'a', theirs(1)), onJ(20, 'b', theirs(1, 2)), onE(11, 'boat'), onJ(21, 'boat')],
      ),
      {
        guesses: [
          [11, 1, 2, 'nickname_alike'],
          [21, 1, 1, 'nickname_alike'],
        ],
      },
    ],
    [
      'for a slot of its own beside the group',
      view([member(1, 'river')], [onE(10, 'ri.ver'), onE(11, 'river')]),
      { group: [[11, 1, 1]], guesses: [[10, 1, 2, 'username_alike']] },
    ],
    [
      'about somebody who left, when no member fits',
      view([member(1, 'river', { in_server: false }), member(2, 'lake')], [onE(10, 'River')]),
      { guesses: [[10, 1, 1, 'username_alike']] },
    ],
    [
      'although somebody who is no longer shown had the name',
      view(
        [notInDiscord(1, 'river'), member(2, 'lake', { nickname: 'river' })],
        [onE(10, 'river')],
      ),
      { guesses: [[10, 2, 1, 'nickname_alike']] },
    ],
    [
      'about the other one, after a no to the first',
      view(
        [member(1, 'one', { nickname: 'boat' }), member(2, 'two', { nickname: 'boat' })],
        [onE(10, 'boat')],
        {
          not_theirs: [{ account_id: embyId(10), person_id: personId(1) }],
        },
      ),
      { guesses: [[10, 2, 1, 'nickname_alike']] },
    ],
  ])('is made %s', check);

  it.each<Case>([
    [
      'the username of somebody who left and the nickname of a member',
      view(
        [member(1, 'river', { in_server: false }), member(2, 'lake', { nickname: 'river' })],
        [onE(10, 'river')],
      ),
      { several: [[10, 1, 2]] },
    ],
    [
      'the name of somebody not in Discord and the nickname of a member',
      view(
        [notInDiscord(1, 'aunt'), member(2, 'lake', { nickname: 'aunt' })],
        [onE(10, 'x', theirs(1)), onJ(20, 'aunt')],
      ),
      { several: [[20, 1, 2]] },
    ],
    [
      'a nickname two members share',
      view(
        [member(1, 'one', { nickname: 'boat' }), member(2, 'two', { nickname: 'Boat!' })],
        [onE(10, 'boat')],
      ),
      { several: [[10, 1, 2]] },
    ],
    [
      'the nickname of one and the display name of another',
      view(
        [member(1, 'one', { nickname: 'boat' }), member(2, 'two', { display_name: 'boat' })],
        [onE(10, 'boat')],
      ),
      { several: [[10, 1, 2]] },
    ],
    [
      'the numbered name of one and the nickname of another',
      view([member(1, 'river'), member(2, 'lake', { nickname: 'river 2' })], [onE(10, 'river_2')]),
      { several: [[10, 1, 2]] },
    ],
    ['a name that is nobody’s', view([member(1, 'river')], [onE(10, 'mountain')]), { rest: [10] }],
    [
      'signs only, which are alike with nothing',
      view([member(1, 'river', { nickname: '***' })], [onE(10, '---')]),
      { rest: [10] },
    ],
  ])('is not made from %s', check);

  it.each<Case>([
    [
      'for slot 2 and 3',
      view(
        [member(1, 'river', { plan: plan('galleon') })],
        [onE(10, 'river_2'), onJ(20, 'River_3')],
      ),
      {
        guesses: [
          [10, 1, 2, 'numbered_name'],
          [20, 1, 3, 'numbered_name'],
        ],
      },
    ],
    [
      'inside the plan’s number only',
      view([member(1, 'river')], [onE(10, 'river_2'), onE(11, 'river_3')]),
      { guesses: [[10, 1, 2, 'numbered_name']], rest: [11] },
    ],
    [
      'for free access up to 3',
      view([member(1, 'river', FREE)], [onE(10, 'river_3')]),
      { guesses: [[10, 1, 3, 'numbered_name']] },
    ],
    [
      'not without a plan',
      view([member(1, 'river', { qualifies: false })], [onE(10, 'river_2')]),
      { rest: [10] },
    ],
    [
      'not for a slot that is taken on this server',
      view(
        [member(1, 'river')],
        [onE(10, 'boat', theirs(1, 2)), onE(11, 'river_2'), onJ(20, 'river_2')],
      ),
      { guesses: [[20, 1, 2, 'numbered_name']], rest: [11] },
    ],
    [
      'never for the username of a member',
      view([member(1, 'river'), member(2, 'river_2')], [onE(10, 'river_2')]),
      { group: [[10, 2, 1]] },
    ],
    [
      'never for the username of a member, also after a no to that member',
      view([member(1, 'river'), member(2, 'river_2')], [onE(10, 'river_2')], {
        not_theirs: [{ account_id: embyId(10), person_id: personId(2) }],
      }),
      { rest: [10] },
    ],
    [
      'never for the username of a member who left',
      view([member(1, 'river'), member(2, 'river_2', { in_server: false })], [onE(10, 'river_2')]),
      { guesses: [[10, 2, 1, 'username_alike']] },
    ],
    [
      'before a likeness that would take the same slot',
      view(
        [member(1, 'river', { nickname: 'boat' })],
        [onE(9, 'x', theirs(1)), onE(10, 'boat'), onE(11, 'river_2')],
      ),
      {
        guesses: [
          [11, 1, 2, 'numbered_name'],
          [10, 1, 3, 'nickname_alike'],
        ],
      },
    ],
    [
      'with 1 or 4 is no numbered name',
      view([member(1, 'river', FREE)], [onE(10, 'river_1'), onE(11, 'river_4')]),
      { rest: [10, 11] },
    ],
  ])('by a numbered name: %s', check);
});

describe('the list', () => {
  const people = [member(1, 'river'), member(2, 'lake'), notInDiscord(3, 'aunt')];

  it('leaves out what has no answer to give', () => {
    const from = view(people, [
      onE(10, 'river', { ...NOBODYS, protected: true }),
      onE(11, 'river', { ...NOBODYS, missing_since: FIRST }),
      onE(12, 'lake', theirs(2)),
      onJ(20, 'template', { ...NOBODYS, account_id: onJellyfin('j-template') }),
      onJ(21, 'aunt', theirs(3)),
    ]);
    check('', from, {});
    const list = matches(from, NOW);
    expect(list.protected_no_move.map(({ id }) => id)).toEqual([10, 20]);
    expect(unansweredAccounts(list)).toBe(0);
  });

  it('leaves out the accounts of a server that is not connected', () => {
    const accounts = [
      onE(10, 'river'),
      onE(11, 'x', { ...NOBODYS, protected: true }),
      onJ(20, 'river'),
    ];
    const from = view(people, accounts);
    const settings = { ...from.settings, emby: { connected: false } };
    const list = matches({ ...from, settings }, NOW);
    expect(list.same_name.map((m) => m.account.id)).toEqual([20]);
    expect(list.can_be_picked.map((m) => m.account.id)).toEqual([20]);
    expect(list.protected_no_move).toEqual([]);
  });

  it('offers for picking what is nobody’s, and what belongs to people not in Discord', () => {
    const from = view(people, [
      onE(10, 'river'),
      onE(11, 'mountain'),
      onE(12, 'lake', theirs(2)),
      onJ(20, 'aunt', theirs(3)),
      onJ(21, 'gone', { ...theirs(3, 2), missing_since: FIRST }),
      onJ(22, 'chief', { ...theirs(3, 3), protected: true }),
    ]);
    expect(matches(from, NOW).can_be_picked.map((m) => [m.account.id, m.person_id])).toEqual([
      [10, null],
      [11, null],
      [20, 3],
    ]);
  });

  it('counts every unanswered account once', () => {
    const from = view(people, [
      onE(10, 'river'),
      onE(11, 'River.'),
      onE(12, 'mountain'),
      onJ(20, 'Lake'),
    ]);
    const list = matches(from, NOW);
    expect([list.same_name.length, list.guesses.length, list.rest.length]).toEqual([1, 2, 1]);
    expect(unansweredAccounts(list)).toBe(4);
  });

  it('is the same however the records are ordered, and changes `seen` with what it shows', () => {
    const accounts = [onE(10, 'river'), onE(11, 'mountain')];
    const { seen } = matches(view(people, accounts), NOW);
    expect(matches(view([...people].reverse(), [...accounts].reverse()), NOW).seen).toBe(seen);
    expect(matches(view(people, [...accounts, onE(12, 'new')]), NOW).seen).not.toBe(seen);
    const joinedAgain = people.map((p) => (p.id === 1 ? { ...p, joined_at: AFTER_FIRST } : p));
    expect(matches(view(joinedAgain, accounts), NOW).seen).not.toBe(seen);
  });

  it('is ready quickly for a large server', () => {
    const many = Array.from({ length: 2000 }, (_, i) => member(i + 1, `member.${i}`));
    const accounts = many
      .slice(0, 500)
      .map((p, i) => onE(5000 + i, i % 2 ? p.name : `member_${i}`));
    const began = performance.now();
    expect(unansweredAccounts(matches(view(many, accounts), NOW))).toBe(500);
    expect(performance.now() - began).toBeLessThan(5000);
  });
});

describe('an account that fits several people', () => {
  const lake = member(2, 'lake', { nickname: 'River' });

  it('names all of them, is in no other group, and counts as unanswered', () => {
    const people = [member(1, 'river'), lake, member(3, 'boat'), member(4, 'moor')];
    const accounts = [onE(10, 'river'), onE(11, 'boat'), onE(12, 'Moor'), onE(13, 'mountain')];
    const from = view(people, accounts);
    check('', from, {
      group: [[11, 3, 1]],
      guesses: [[12, 4, 1, 'username_alike']],
      several: [[10, 1, 2]],
      rest: [13],
    });
    const list = matches(from, NOW);
    expect(unansweredAccounts(list)).toBe(4);
    expect(list.can_be_picked.map(({ account }) => account.id)).toEqual([10, 11, 12, 13]);
  });

  it('is a guess once the owner said no to all but one', () => {
    const third = member(3, 'boat', { display_name: 'river' });
    const no = (person: number) => ({ account_id: embyId(10), person_id: personId(person) });
    const after = (...not_theirs: ReturnType<typeof no>[]) =>
      view([member(1, 'river'), lake, third], [onE(10, 'river')], { not_theirs });
    check('', after(no(3)), { several: [[10, 1, 2]] });
    check('', after(no(1), no(3)), { guesses: [[10, 2, 1, 'nickname_alike']] });
  });

  it('is in exactly one group, whatever the names are', () => {
    // Every pair of names, for two people and two accounts, with somebody who left among them.
    const names = ['river', 'River', 'ri.ver', 'river_2', 'river 2', 'lake'];
    for (const one of names)
      for (const two of names)
        for (const nickname of [null, ...names])
          for (const in_server of [true, false]) {
            const people = [member(1, one), member(2, two, { nickname, in_server })];
            const list = matches(
              view(
                people,
                names.map((name, i) => onE(10 + i, name)),
              ),
              NOW,
            );
            const { same_name, guesses, fits_several, rest } = list;
            const ids = [...same_name, ...guesses, ...fits_several].map((m) => m.account.id);
            expect([...ids, ...rest.map(({ id }) => id)].sort()).toEqual([10, 11, 12, 13, 14, 15]);
            for (const { people } of fits_several) expect(people).toEqual([1, 2]);
          }
  });
});

describe('the template', () => {
  it('is known by its ID however that is written, also while it cannot be used', () => {
    const account_id = onJellyfin('AB-CD');
    const accounts = [onJ(20, 'river', { ...NOBODYS, account_id, is_on: false })];
    const { settings, ...from } = view([member(1, 'river')], accounts);
    const chosen_template_id = onJellyfin('abcd');
    const template = { connected: true, template_id: null, chosen_template_id };
    const list = matches({ ...from, settings: { ...settings, jellyfin: template } }, NOW);
    expect([list.same_name, list.guesses, list.rest]).toEqual([[], [], []]);
    expect(list.protected_no_move.map(({ id }) => id)).toEqual([20]);
  });
});

describe('a name with an unfinished make', () => {
  const people = [member(1, 'river'), member(2, 'lake')];
  const accounts = [onJ(20, 'river'), onJ(21, 'River_2'), onJ(22, 'boat'), onE(10, 'river')];
  const facts = { files: null, next_file: null, waiting_since: null, stopped: null };
  const make = (change: Partial<Work> = {}, slots: [Slot, string | null][] = [[1, null]]) =>
    ({
      id: 1,
      request_id: 'r',
      person_id: 1,
      kind: 'make',
      by: 'owner',
      occasion: null,
      state: 'waiting',
      waits_for: null,
      code: null,
      finished_at: null,
      created_at: NOW,
      facts: {
        ...facts,
        asked: { accounts: slots.map(([slot, typed_name]) => ({ slot, typed_name })) },
      },
      ...change,
    }) as unknown as Work;
  const step = (state: string, name = 'river', item = 0) =>
    ({
      work_id: 1,
      n: item,
      attempt: 1,
      action: 'make_account',
      state,
      target: state === 'waiting' ? null : { server: 'jellyfin', slot: item + 1, name },
      facts: { item, absent_at: null, made: state === 'done' ? onJellyfin('j-made') : null },
    }) as unknown as RecordsView['steps'][number];
  const listed = (work: Work[], steps: RecordsView['steps'] = []) => {
    const list = matches(view(people, accounts, { work, steps }), NOW);
    const ids = [...list.same_name, ...list.guesses].map((m) => m.account.id);
    const all = [...ids, ...list.rest.map(({ id }) => id)].sort();
    expect(list.can_be_picked.map((m) => m.account.id).sort()).toEqual(all);
    return all;
  };

  it.each<[string, Work[], RecordsView['steps'], number[]]>([
    ['before its request', [make()], [], [10, 21, 22]],
    ['while its step waits', [make({ state: 'running' })], [step('waiting')], [10, 21, 22]],
    ['while it is sent', [make({ state: 'running' })], [step('sent')], [10, 21, 22]],
    ['while its result is unknown', [make({ state: 'checking' })], [step('unknown')], [10, 21, 22]],
    [
      'of the second slot',
      [
        make({}, [
          [1, null],
          [2, null],
        ]),
      ],
      [step('done')],
      [10, 20, 22],
    ],
    ['with a typed name', [make({}, [[1, 'Boat']])], [], [10, 20, 21]],
    [
      'with another name after a failed one',
      [make({ state: 'waiting' }, [[1, 'boat']])],
      [step('not_done')],
      [10, 21],
    ],
    ['once the account is made', [make({ state: 'running' })], [step('done')], [10, 20, 21, 22]],
    ['that ended', [make({ state: 'stopped' })], [step('unknown')], [10, 20, 21, 22]],
    ['that is held', [make({ state: 'held' })], [], [10, 20, 21, 22]],
  ])('%s', (_, work, steps, expected) => {
    expect(listed(work, steps)).toEqual(expected);
  });

  it('is only a guess once the make was given up without a result', () => {
    const ended = make({ state: 'stopped', finished_at: NOW });
    const group = (state: string, work = ended) =>
      shown(view(people, accounts, { work: [work], steps: [step(state)] })).group;
    // The Emby account of that name was not made by us.
    expect(group('unknown')).toEqual([[10, 1, 1]]);
    expect(group('not_done')).toEqual([
      [20, 1, 1],
      [10, 1, 1],
    ]);
    const { guesses } = shown(view(people, accounts, { work: [ended], steps: [step('unknown')] }));
    expect(guesses).toContainEqual([20, 1, 1, 'username_alike']);
  });

  it('is found in a move too, and keeps its slot', () => {
    const pairs = [
      { emby: 10, jellyfin: 22 },
      { emby: 10, jellyfin: { slot: 1, typed_name: 'new' } },
    ];
    const move = make({ kind: 'move', facts: { ...facts, asked: { pairs } } } as object);
    const from = view(people, accounts, { work: [move] });
    expect(unfinishedMakes(from)).toEqual([{ work_id: 1, person_id: 1, slot: 1, name: 'new' }]);
    // The same name, but slot 1 on Jellyfin is about to be taken.
    expect(shown(from).group).toEqual([[10, 1, 1]]);
    expect(shown(from).guesses).toContainEqual([20, 1, 3, 'username_alike']);
  });
});
