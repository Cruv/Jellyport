/** Sending, showing and handing over logins, in the test world (D, G). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountId, PlainText } from '../server/http/answers.js';
import { loginReceived, showLogin } from '../server/work/login.js';
import { MINUTE, PUBLIC_URL, startWork, type WorkWorld } from './fixtures/work.js';
import type { Fault, WorldCall } from './fixtures/world.js';

const MAKER = 'pepper_moth';
const READY = ['make_account done', 'apply_template done'];
/** What Discord answers when somebody takes no messages. */
const SHUT: Fault = {
  kind: 'status',
  status: 403,
  body: { code: 50007, message: 'Cannot send messages to this user' },
};

let work: WorkWorld;
let again: WorldCall['call'][];
beforeEach(async () => {
  work = await startWork();
  again = [];
});
afterEach(() => work.close({ again }));

const message = (fault: Fault, skip = 0) =>
  work.world.inject({ service: 'discord', call: 'send_message', fault, skip });
const accountId = (name: PlainText) => work.account(name)!.id as AccountId<'jellyfin'>;
const inJellyfin = (name: string) => work.world.jellyfin.state.find(name)!;
const show = (name = MAKER, person = MAKER) =>
  showLogin(work.records, work.person(person).id, accountId(name));
const roles = (...names: ('sloop' | 'brigantine' | 'verified' | 'tos')[]) =>
  work.world.discord.gateway.update(
    work.person(MAKER).discord_id!,
    names.map((name) => work.world.discord.roles[name]),
    true,
  );

/** An account whose first message was refused, so that its login is kept. */
async function kept(): Promise<void> {
  const refused = message(SHUT);
  work.make(MAKER, 1);
  await work.settle();
  refused.remove();
  expect(work.login(MAKER)).toBe('refused');
}

describe('a login that is sent with the make', () => {
  it('that Discord refuses is kept, does not stop the work, and is not sent again', async () => {
    message(SHUT);
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.steps(id)).toEqual([...READY, 'send_login refused message_refused']);
    expect(work.login(MAKER)).toBe('refused');
    expect(work.history(MAKER)).toEqual(['account_made', 'login_not_sent']);
    await work.later(60 * MINUTE);
    await work.restart();
    await work.later(60 * MINUTE);
    expect(work.arrived('send_message')).toBe(1);
    expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
  });

  it.each<[string, Fault, number]>([
    ['its answer is lost', { kind: 'lost' }, 1],
    ['it is lost itself', { kind: 'lost', applied: false }, 0],
    ['Discord fails', { kind: 'status', status: 500 }, 0],
  ])('is never sent again when %s', async (_, fault, arrived) => {
    message(fault);
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.steps(id)[2]).toMatch(/^send_login unknown /);
    // The second account does not wait for it.
    expect(work.steps(id).slice(3)).toEqual([...READY, 'send_login done']);
    expect(work.login(MAKER)).toBe('unknown');
    expect(work.login(`${MAKER}_2`)).toBeNull();
    await work.restart();
    await work.later(60 * MINUTE);
    expect(work.arrived('send_message')).toBe(2);
    expect(work.delivered(MAKER).filter((name) => name === MAKER)).toHaveLength(arrived);
    expect(await work.engine.check(id)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
  });

  it('waits when Discord says that there are too many, and is sent later', async () => {
    message({
      kind: 'status',
      status: 429,
      body: { retry_after: 0.03, global: false },
      headers: { 'retry-after': '0.03' },
    });
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)).toEqual([...READY, 'send_login waiting']);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    expect(work.login(MAKER)).toBe('held');
    // The library adds a little to the time that Discord named, on the real clock.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await work.later(MINUTE);
    expect(work.steps(id)).toEqual([...READY, 'send_login done']);
    expect(work.delivered(MAKER)).toEqual([MAKER]);
  });

  it.each(['before', 'after'] as const)(
    'is not known after a kill directly %s it was sent, and never sent again',
    async (when) => {
      const stalled = work.stall('send_login', when);
      const id = work.make(MAKER, 1, 2);
      work.engine.run();
      await stalled;
      expect(work.login(MAKER)).toBe('sending');
      await work.restart();
      await work.settle();
      expect(work.steps(id)).toEqual([
        ...READY,
        'send_login unknown result_unknown',
        ...READY,
        'send_login done',
      ]);
      expect(work.work(id).state).toBe('done');
      expect(work.login(MAKER)).toBe('unknown');
      expect(work.history(MAKER)).toContain('login_not_sent');
      expect(work.delivered(MAKER).filter((name) => name === MAKER)).toHaveLength(
        when === 'after' ? 1 : 0,
      );
    },
  );

  it('that arrived, and whose result cannot be saved, is not known and not sent again', async () => {
    const id = work.make(MAKER, 1);
    work.failAfter('send_login');
    await work.settle();
    expect(work.steps(id)).toEqual([...READY, 'send_login unknown result_unknown']);
    expect(work.login(MAKER)).toBe('unknown');
    expect(work.log).toEqual([`unexpected work/make ${id} Error`]);
    await work.later(60 * MINUTE);
    expect(work.arrived('send_message')).toBe(1);
    expect(work.delivered(MAKER)).toEqual([MAKER]);
  });

  it('three accounts with the first message refused: three accounts, three known states', async () => {
    const { galleon, verified, tos } = work.world.discord.roles;
    work.world.discord.gateway.join('tall_mate', [galleon, verified, tos], { silent: true });
    work.read('discord');
    message(SHUT);
    const id = work.make('tall_mate', 1, 2, 3);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.steps(id)).toEqual([
      ...READY,
      'send_login refused message_refused',
      ...READY,
      'send_login done',
      ...READY,
      'send_login done',
    ]);
    expect(work.login('tall_mate')).toBe('refused');
    expect(work.login('tall_mate_2')).toBeNull();
    expect(work.login('tall_mate_3')).toBeNull();
    expect(work.delivered('tall_mate')).toEqual(['tall_mate_2', 'tall_mate_3']);
  });
});

describe('a login that a check refuses', () => {
  /** Between the template and the message. */
  const beforeTheMessage = (change: () => void) =>
    work.world.inject({
      service: 'jellyfin',
      call: 'set_layout',
      fault: { kind: 'meanwhile', when: 'after', do: change },
    });
  const leave = () => work.world.discord.gateway.members.delete(work.person(MAKER).discord_id!);
  const discordOff = () =>
    work.records.change((change) =>
      change.saveSetting('discord', { ...change.setting('discord'), on: false }),
    );

  it.each<[string, string, () => void]>([
    ['they left', 'not_a_member', () => void leave()],
    ['they lost their role', 'not_allowed_on', () => roles('verified', 'tos')],
  ])('is not sent, and the work goes on: %s', async (_, code, change) => {
    beforeTheMessage(change);
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)).toEqual([...READY, `send_login not_done ${code}`]);
    const [, , step] = work.records.steps(id);
    expect(step).toMatchObject({ sent_at: null, code });
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.login(MAKER)).toBe('held');
    expect(work.arrived('send_message')).toBe(0);
  });

  it.each<[string, string, () => void]>([
    ['Discord was switched off', 'not_connected', discordOff],
    [
      'the account is off',
      'jellyfin_not_ready',
      () => void (inJellyfin(MAKER).policy.IsDisabled = true),
    ],
    [
      'the account is an administrator',
      'protected_account',
      () => void (inJellyfin(MAKER).policy.IsAdministrator = true),
    ],
  ])('is not sent when the owner sends it either: %s', async (_, code, change) => {
    await kept();
    const id = work.send(MAKER, MAKER);
    change();
    await work.settle();
    expect(work.steps(id)).toEqual([`send_login not_done ${code}`]);
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.login(MAKER)).toBe('refused');
    expect(work.arrived('send_message')).toBe(1);
  });

  it('is held without a step when Discord is switched off during the make', async () => {
    beforeTheMessage(discordOff);
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)).toEqual(READY);
    expect(work.work(id).state).toBe('done');
    expect(work.login(MAKER)).toBe('held');
  });

  it('because its account has no template yet is not sent when the owner sends it either', async () => {
    work.world.inject({
      service: 'jellyfin',
      call: 'set_policy',
      fault: { kind: 'status', status: 403 },
    });
    work.make(MAKER, 1);
    await work.settle();
    expect(work.account(MAKER)!.set_up_at).toBeNull();
    const id = work.send(MAKER, MAKER);
    await work.settle();
    expect(work.steps(id)).toEqual(['send_login not_done not_set_up']);
    expect(work.login(MAKER)).toBe('held');
    expect(work.arrived('send_message')).toBe(0);
  });

  it('because the check itself fails ends as not sent, and the next account is made', async () => {
    beforeTheMessage(() => void work.failing.add('login'));
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    const not_sent = 'send_login not_done unexpected';
    expect(work.steps(id)).toEqual([...READY, not_sent, ...READY, not_sent]);
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(new Set(work.log)).toEqual(new Set([`unexpected work/send_login ${id} Error`]));
    expect([work.login(MAKER), work.login(`${MAKER}_2`)]).toEqual(['held', 'held']);
    work.failing.clear();
    await work.later(60 * MINUTE);
    expect(work.arrived('send_message')).toBe(0);
    work.send(MAKER, MAKER);
    await work.settle();
    expect(work.delivered(MAKER)).toEqual([MAKER]);
  });

  it('that can never be checked in one piece ends after an hour, and the next is made', async () => {
    let changes = 0;
    beforeTheMessage(() => {
      work.world.inject({
        service: 'discord',
        call: 'member',
        times: Infinity,
        fault: {
          kind: 'meanwhile',
          when: 'after',
          do: () => void work.keep(MAKER, ++changes % 2 ? 'free' : 'plan'),
        },
      });
    });
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.work(id).state).toBe('waiting');
    expect(work.steps(id)).toEqual(READY);
    await work.later(61 * MINUTE);
    expect(work.steps(id)).toEqual([...READY, 'send_login not_done unexpected']);
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    expect(work.login(MAKER)).toBe('held');
  });

  it('is not given up because the app was not running for hours', async () => {
    const { unverifiable } = work.world.discord.gateway.faults;
    beforeTheMessage(() => void unverifiable.add(work.person(MAKER).discord_id!));
    const id = work.make(MAKER, 1);
    await work.settle();
    await work.later(5 * MINUTE);
    await work.stop();
    await work.start();
    // The first look, eight hours later, comes before Discord can be read.
    await work.later(8 * 60 * MINUTE);
    expect(work.steps(id)).toEqual(READY);
    unverifiable.clear();
    await work.later(MINUTE);
    expect(work.steps(id)).toEqual([...READY, 'send_login done']);
    expect(work.delivered(MAKER)).toEqual([MAKER]);
  });

  it('is not tried again after a restart, also when they are back', async () => {
    const { members } = work.world.discord.gateway;
    const member = members.get(work.person(MAKER).discord_id!)!;
    beforeTheMessage(() => void leave());
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)[2]).toBe('send_login not_done not_a_member');
    members.set(member.id, member);
    await work.later(60 * MINUTE);
    await work.restart();
    await work.later(60 * MINUTE);
    expect(work.engine.again(id, null)).toMatchObject({ refusal: { code: 'changed' } });
    expect(work.steps(id)).toEqual([...READY, 'send_login not_done not_a_member']);
    expect(work.arrived('send_message')).toBe(0);
    // Only the owner sends it.
    const sent = work.send(MAKER, MAKER);
    await work.settle();
    expect(work.steps(sent)).toEqual(['send_login done']);
    expect(work.delivered(MAKER)).toEqual([MAKER]);
  });

  it('because the member could not be read for an hour ends as not sent, not as stopped', async () => {
    const { unverifiable } = work.world.discord.gateway.faults;
    beforeTheMessage(() => void unverifiable.add(work.person(MAKER).discord_id!));
    const id = work.make(MAKER, 1);
    await work.settle();
    expect(work.steps(id)).toEqual(READY);
    expect(work.work(id)).toMatchObject({ state: 'waiting', waits_for: 'discord' });
    await work.later(30 * MINUTE);
    expect(work.work(id).state).toBe('waiting');
    await work.later(31 * MINUTE);
    expect(work.steps(id)).toEqual([...READY, 'send_login not_done discord_refused']);
    expect(work.work(id)).toMatchObject({ state: 'done', code: null });
    unverifiable.clear();
    await work.restart();
    await work.later(60 * MINUTE);
    expect(work.arrived('send_message')).toBe(0);
  });
});

describe('a login goes only to its account and its person', () => {
  const others: [string, () => void][] = [
    ['renamed in Jellyfin', () => void (inJellyfin(MAKER).name = 'renamed')],
    [
      'renamed, and a reading saw it',
      () => {
        inJellyfin(MAKER).name = 'renamed';
        work.read('jellyfin');
      },
    ],
    [
      'replaced by another account of that name',
      () => {
        work.world.jellyfin.state.accounts.delete(inJellyfin(MAKER).id);
        work.world.jellyfin.state.add({ name: MAKER }, 'somebody-elses-1');
      },
    ],
    [
      'linked to somebody else',
      () =>
        work.records.change((change) => {
          change.unlinkAccount(accountId(MAKER));
          change.linkAccount(accountId(MAKER), work.person('old_tide').id, 1);
        }),
    ],
    ['not linked any more', () => work.records.change((c) => c.unlinkAccount(accountId(MAKER)))],
    [
      'gone from Jellyfin',
      () => void work.world.jellyfin.state.accounts.delete(inJellyfin(MAKER).id),
    ],
  ];

  it.each(others)('%s: no login, and the work stops with `changed`', async (_, change) => {
    await kept();
    const id = work.send(MAKER, MAKER);
    change();
    await work.settle();
    expect(work.steps(id)).toEqual(['send_login not_done changed']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    // It stays kept. Only the owner decides what happens with it.
    expect(work.records.view().logins).toMatchObject([{ state: 'refused' }]);
    await work.restart();
    await work.later(60 * MINUTE);
    expect(work.arrived('send_message')).toBe(1);
    expect(work.delivered(MAKER)).toEqual([]);
  });

  it.each(others.slice(3, 5))('%s during the check: the same', async (_, change) => {
    await kept();
    work.world.inject({
      service: 'discord',
      call: 'member',
      fault: { kind: 'meanwhile', when: 'after', do: change },
    });
    const id = work.send(MAKER, MAKER);
    await work.settle();
    expect(work.steps(id)).toEqual(['send_login not_done changed']);
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
    expect(work.arrived('send_message')).toBe(1);
  });

  it.each(others.slice(0, 2))(
    '%s in the middle of a make: no login and no further account',
    async (_, change) => {
      work.world.inject({
        service: 'jellyfin',
        call: 'set_layout',
        fault: { kind: 'meanwhile', when: 'after', do: change },
      });
      const id = work.make(MAKER, 1, 2);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(work.arrived('make_account')).toBe(1);
      expect(work.arrived('send_message')).toBe(0);
    },
  );

  it('replaced in the middle of a make: nobody can say if it had its template', async () => {
    const [, replace] = others[2]!;
    work.world.inject({
      service: 'jellyfin',
      call: 'set_layout',
      fault: { kind: 'meanwhile', when: 'after', do: replace },
    });
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    await work.later(60 * MINUTE);
    expect(work.steps(id)[1]).toMatch(/^apply_template unknown /);
    expect(work.work(id).state).toBe('checking');
    expect(work.arrived('make_account')).toBe(1);
    expect(work.arrived('send_message')).toBe(0);
  });

  it('with the address that is saved at that moment', async () => {
    const elsewhere = 'https://films.example.test';
    work.world.inject({
      service: 'discord',
      call: 'member',
      skip: 2, // The two reads for the make.
      fault: {
        kind: 'meanwhile',
        when: 'before',
        do: () =>
          work.records.change((change) =>
            change.saveSetting('jellyfin', {
              ...change.setting('jellyfin'),
              public_url: elsewhere,
            }),
          ),
      },
    });
    work.make(MAKER, 1);
    await work.settle();
    const text = JSON.stringify(work.world.discord.gateway.messages);
    expect(text).toContain(elsewhere);
    expect(text).not.toContain(PUBLIC_URL);
    expect(work.delivered(MAKER)).toEqual([MAKER]);
  });

  it('a linked account that was not made here has no login, and no password is set', async () => {
    work.link('jellyfin', 'fenwick', MAKER);
    const id = work.send(MAKER, 'fenwick');
    await work.settle();
    expect(work.steps(id)).toEqual(['send_login not_done changed']);
    expect(work.arrived('send_message') + work.arrived('set_password')).toBe(0);
  });
});

describe('the owner', () => {
  it('sends a kept login again, and it is kept until it arrived', async () => {
    await kept();
    const refused = message(SHUT);
    const first = work.send(MAKER, MAKER);
    await work.settle();
    expect(work.steps(first)).toEqual(['send_login refused message_refused']);
    expect(work.work(first).state).toBe('done');
    refused.remove();
    const second = work.send(MAKER, MAKER);
    await work.settle();
    expect(work.steps(second)).toEqual(['send_login done']);
    expect(work.login(MAKER)).toBeNull();
    expect(work.delivered(MAKER)).toEqual([MAKER]);
    expect(work.passwords.size).toBe(1);
    // Now there is nothing left to send.
    const third = work.send(MAKER, MAKER);
    await work.settle();
    expect(work.work(third)).toMatchObject({ state: 'stopped', code: 'changed' });
  });

  it('is shown a login as often as he asks, and it stays kept', async () => {
    await kept();
    for (let n = 0; n < 3; n++)
      expect(show()).toEqual({
        ok: true,
        value: {
          name: MAKER,
          password: [...work.passwords][0],
          public_url: PUBLIC_URL,
          still_kept: true,
        },
      });
    expect(work.login(MAKER)).toBe('refused');
    expect(work.history(MAKER).filter((code) => code === 'login_shown')).toHaveLength(3);
    expect(work.arrived('send_message')).toBe(1);
  });

  describe('who gave them the login himself, before the rest was done', () => {
    const TIDE = 'old_tide';
    const discord = (on: boolean) =>
      work.records.change((change) =>
        change.saveSetting('discord', { ...change.setting('discord'), on }),
      );
    async function halfDone(): Promise<number> {
      work.keep(TIDE, 'free');
      discord(false);
      work.world.inject({
        service: 'jellyfin',
        call: 'make_account',
        skip: 1,
        fault: { kind: 'status', status: 403 },
      });
      const accounts = (['tide_one', 'tide_two'] as const).map((typed_name, index) => {
        return { slot: (index + 1) as 1 | 2, typed_name };
      });
      const id = work.make(TIDE, ...accounts);
      await work.settle();
      expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
      const person = work.person(TIDE).id;
      expect(loginReceived(work.records, person, accountId('tide_one'))).toMatchObject({
        ok: true,
      });
      discord(true);
      return id;
    }

    it('finishes the work with one "Try again", and nothing is sent for that account', async () => {
      const id = await halfDone();
      expect(work.engine.again(id as never, null)).toMatchObject({ ok: true });
      await work.engine.idle();
      expect(work.work(id as never)).toMatchObject({ state: 'done', code: null });
      expect(work.delivered(TIDE)).toEqual(['tide_two']);
      expect(work.arrived('send_message')).toBe(1);
      expect(work.history(TIDE)).not.toContain('login_not_sent');
    });

    it.each(['renamed', 'relinked', 'gone'])('stops when that account is %s', async (how) => {
      const id = await halfDone();
      const { accounts } = work.world.jellyfin.state;
      const account = work.account('tide_one')!;
      if (how === 'renamed') accounts.get(account.account_id)!.name = 'other';
      if (how === 'gone') accounts.delete(account.account_id);
      if (how === 'relinked')
        work.records.change((change) => {
          change.unlinkAccount(account.id);
          change.linkAccount(account.id, work.person(MAKER).id, 1);
        });
      work.engine.again(id as never, null);
      await work.engine.idle();
      expect(work.work(id as never)).toMatchObject({ state: 'stopped', code: 'changed' });
      expect(work.arrived('make_account')).toBe(2);
      expect(work.arrived('send_message')).toBe(0);
    });
  });

  it('never sends a refused message again with "Try again"', async () => {
    const him = work.person(MAKER).discord_id!;
    work.world.discord.gateway.refused.add(him);
    work.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      skip: 1,
      fault: { kind: 'status', status: 403 },
    });
    const id = work.make(MAKER, 1, 2);
    await work.settle();
    expect(work.work(id)).toMatchObject({ state: 'stopped', code: 'media_refused' });
    work.world.discord.gateway.refused.delete(him);
    expect(work.engine.again(id, null)).toMatchObject({ ok: true });
    await work.engine.idle();
    expect(work.work(id).state).toBe('done');
    expect(work.delivered(MAKER)).toEqual([`${MAKER}_2`]);
    expect(work.login(MAKER)).toBe('refused');
  });

  it('is told that they have it, and only then is it deleted', async () => {
    await kept();
    const person = work.person(MAKER).id;
    const other = work.person('old_tide').id;
    expect(loginReceived(work.records, other, accountId(MAKER))).toMatchObject({
      refusal: { code: 'not_linked' },
    });
    expect(show(MAKER, 'old_tide')).toMatchObject({ refusal: { code: 'not_linked' } });
    // Work that may still send it.
    const open = work.send(MAKER, MAKER);
    expect(loginReceived(work.records, person, accountId(MAKER))).toMatchObject({
      refusal: { code: 'busy', facts: { work_id: open } },
    });
    expect(work.login(MAKER)).toBe('refused');
    work.engine.stop(open);
    expect(loginReceived(work.records, person, accountId(MAKER))).toMatchObject({ ok: true });
    expect(work.login(MAKER)).toBeNull();
    expect(work.history(MAKER)).toContain('login_received');
    expect(show()).toMatchObject({ refusal: { code: 'changed' } });
    expect(loginReceived(work.records, person, accountId(MAKER))).toMatchObject({
      refusal: { code: 'changed' },
    });
  });
});
