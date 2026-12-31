// The findings R1 to R14 of the second design review, each run against the whole app (task 3.4). R2,
// R3 and R10 are about the build plan and who writes which file, so they have no test. See
// docs/rewrite/design/06-architecture-recheck.md, and section 7 of the design for the rules.
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkId } from '../../server/http/answers.js';
import type { Fault } from '../fixtures/world.js';
import { startScenario, uuid, type Scenario, type ScenarioOptions } from './scenario.js';

let s: Scenario;
afterEach(async () => {
  await s.close();
});
const start = async (options: ScenarioOptions = {}) => {
  s = await startScenario(options);
};
/** Another night's Jellyfin backup is asked for in the same words, so `repeats`. */
const withFiles: ScenarioOptions = {
  repeats: true,
  helper: true,
  prepare: (_change, world) => world.files.makeEmby(),
};
const down = (service: 'emby' | 'jellyfin') =>
  s.world.inject({ service, times: Infinity, fault: { kind: 'status', status: 503 } });
/** Copies this pair and ends Emby, up to the wait for the next file. */
async function endsEmby(name: string) {
  const pairs = [s.pair(name)];
  await s.next(name, 'copy');
  expect((await s.does('POST /api/people/:id/move', name, { pairs })).state).toBe('done');
  const more = s.watchesMore(name);
  await s.next(name, 'end_emby');
  const ends = await s.does('POST /api/people/:id/end-emby', name, { pairs });
  expect(ends).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
  expect(s.isOn('emby', name)).toBe(false);
  expect(s.watched('jellyfin', name)).not.toEqual(expect.arrayContaining([more[0]]));
  return { ends, more };
}

/** Discord takes the next message or refuses it, and in the first case its answer is lost. */
const MESSAGES: [string, Fault, 'unknown' | 'refused'][] = [
  ['is refused', { kind: 'status', status: 403, body: { code: 50007, message: 'No.' } }, 'refused'],
  ['has no known result', { kind: 'lost' }, 'unknown'],
];
const message = (fault: Fault) =>
  s.world.inject({ service: 'discord', call: 'send_message', fault });
const messageStep = (id: WorkId) =>
  s.t
    .records()
    .steps(id)
    .find(({ action }) => action.startsWith('send_'));

describe('R1. A message that does not arrive', () => {
  it.each(MESSAGES)(
    'does not keep the last copy from being made when it %s',
    async (_how, fault, state) => {
      await start(withFiles);
      await s.files();
      message(fault);
      const { ends, more } = await endsEmby('juniper');
      expect(messageStep(ends.id)?.state).toBe(state);
      await s.nextEmbyFile();
      expect(await s.t.ended(ends.id)).toMatchObject({ state: 'done' });
      expect(s.watched('jellyfin', 'juniper')).toEqual(expect.arrayContaining([...more]));
    },
    60_000,
  );

  it('is not needed for somebody who is not in Discord', async () => {
    await start(withFiles);
    await s.files();
    const rosalind = 'Aunt Rosalind';
    const pairs = [
      { emby: s.t.account('emby', rosalind).id, jellyfin: { slot: 1, typed_name: null } },
    ];
    await s.next(rosalind, 'make_jellyfin');
    const move = await s.does('POST /api/people/:id/move', rosalind, { pairs });
    expect(move.state).toBe('done');
    // Nobody can send it, so the owner is asked to pass it on.
    const need = await s.need(rosalind, 'login_undelivered');
    expect(need.answers).toEqual(['show', 'received']);
    const { id } = s.t.person(rosalind);
    const body = () => ({
      seen: s.t.seen(rosalind),
      account: s.t.account('jellyfin', rosalind).id,
    });
    await s.ask('POST /api/people/:id/login/received', body(), { id });
    await s.next(rosalind, 'end_emby');
    const ends = await s.does('POST /api/people/:id/end-emby', rosalind, {
      pairs: [s.pair(rosalind)],
    });
    expect(ends).toMatchObject({ state: 'waiting', waits_for: 'next_emby_file' });
    await s.nextEmbyFile();
    expect(await s.t.ended(ends.id)).toMatchObject({ state: 'done' });
    const actions = s.t
      .records()
      .steps(ends.id)
      .map(({ action }) => action);
    expect(actions).toEqual(['turn_off', 'copy']);
    expect(s.world.discord.gateway.messages).toEqual([]);
  }, 60_000);

  it.each(MESSAGES)(
    'does not keep the other accounts from being made when it %s, and is asked about',
    async (_how, fault, state) => {
      // At the end the owner sends the same words again, whether or not they arrived.
      await start({ repeats: true });
      s.roles('pepper_moth', 'galleon');
      await s.pass(5);
      message(fault);
      const work = await s.makes('pepper_moth', 1, 2, 3);
      expect(work.state).toBe('done');
      expect(messageStep(work.id)?.state).toBe(state);
      const arrived = state === 'unknown' ? ['pepper_moth'] : [];
      expect(s.logins('pepper_moth')).toEqual([...arrived, 'pepper_moth_2', 'pepper_moth_3']);
      const asked = (await s.t.page('pepper_moth')).needs.filter(
        ({ code }) => code === 'login_undelivered',
      );
      expect(asked).toHaveLength(1);
      const account = s.t.account('jellyfin', 'pepper_moth');
      // The owner is told which of the two it was, and decides: it may have arrived.
      expect(asked[0]).toMatchObject({
        facts: { account: { id: account.id }, state },
        answers: ['send', 'show', 'received'],
      });
      // Sent once more, it arrives, and nothing is asked any more.
      await s.does('POST /api/people/:id/login/send', 'pepper_moth', { account: account.id });
      expect(await s.asked('pepper_moth')).toEqual([]);
    },
    30_000,
  );
});

describe('R4. A paying member whose accounts were off before the app came', () => {
  it('is asked about, and the answer turns on what it names', async () => {
    await start();
    s.roles('driftwood', 'sloop');
    await s.pass(5);
    const { facts, answers } = await s.need('driftwood', 'paid_but_off');
    expect(answers).toEqual(['turn_on', 'leave']);
    expect(facts.accounts.map(({ server }) => server).sort()).toEqual(['emby', 'jellyfin']);
    const accounts = facts.accounts.map(({ id }) => id);
    expect((await s.does('POST /api/people/:id/turn-on', 'driftwood', { accounts })).state).toBe(
      'done',
    );
    expect(s.isOn('jellyfin', 'driftwood')).toBe(true);
    expect(await s.asked('driftwood')).toEqual([]);
  }, 30_000);
});

describe('R5. An account that nobody has said anything about, and switch 1', () => {
  it('makes nothing for whoever started paying meanwhile, also not after the bulk answer', async () => {
    await start();
    await s.switchOn('make');
    s.world.jellyfin.state.add({ name: 'grey_heron' });
    await s.member('silver_oar');
    await s.pass(5);
    s.roles('silver_oar', 'sloop');
    await s.pass(5);
    expect(s.wrote()).toEqual([]);
    const { seen, rest } = (await s.ask('GET /api/matches')).body;
    expect(rest.map(({ name }) => name)).toEqual(['grey_heron']);
    await s.ask('POST /api/matches/not-in-discord', { seen, accounts: rest.map(({ id }) => id) });
    for (const minutes of [5, 16, 60]) await s.pass(minutes);
    expect(s.wrote()).toEqual([]);
    expect(await s.asked('silver_oar')).toEqual(['accounts_owed']);

    // It was theirs after all: it can still be picked, and the link moves.
    const list = (await s.ask('GET /api/matches')).body;
    expect(JSON.stringify(list)).toContain('grey_heron');
    const account = s.t.account('jellyfin', 'grey_heron').id;
    const person_id = s.t.person('silver_oar').id;
    const links = [{ account, person_id, slot: 1 }];
    const accept = await s.ask('POST /api/matches/accept', { seen: list.seen, links });
    expect(accept.body.results).toMatchObject([{ refusal: null }]);
    expect(s.t.account('jellyfin', 'grey_heron')).toMatchObject({ person_id, slot: 1 });
    expect(await s.asked('silver_oar')).toEqual([]);
    // And when they stop paying, they are asked about like everybody.
    s.roles('silver_oar');
    await s.pass(5);
    await s.pass(16);
    expect(await s.asked('silver_oar')).toEqual(['lost_plan']);
  }, 30_000);
});

describe('R6. End Emby is refused while the person could not go on with Jellyfin', () => {
  it('without a login that arrived, without a copy, and with old files', async () => {
    await start(withFiles);
    await s.files();
    // The page does not offer it, and a page from before that did is told that it is out of date.
    const cannotEnd = async (name: string) => {
      const { next } = await s.t.page(name);
      expect(next.map(({ code }) => code)).not.toContain('end_emby');
      const pairs = [s.pair(name)];
      const answer = await s.t.tap('POST /api/people/:id/end-emby', name, { pairs });
      expect(answer).toMatchObject({ status: 409, body: { code: 'changed' } });
    };
    // Never copied.
    await cannotEnd('juniper');
    // The login of the new account was refused.
    const emby = s.t.account('emby', 'shut_door').id;
    const pairs = [{ emby, jellyfin: { slot: 1, typed_name: null } }];
    await s.next('shut_door', 'make_jellyfin');
    await s.does('POST /api/people/:id/move', 'shut_door', { pairs });
    await cannotEnd('shut_door');
    // Work that is there all the same, as if the page had offered it, looks for itself.
    const asked = { pairs: [s.pair('shut_door')] };
    const person_id = s.t.person('shut_door').id;
    const work = { kind: 'end_emby', asked, person_id, by: 'owner', request_id: uuid() };
    const { id } = s.t.make(work as never);
    await s.pass(5);
    expect(s.t.work(id).state).toBe('stopped');
    expect(await s.need('shut_door', 'work_stopped')).toMatchObject({
      facts: {
        refusal: { code: 'jellyfin_not_ready', facts: { reason: 'login_undelivered' } },
      },
    });
    // The helper made no file for three days.
    const move = { pairs: [s.pair('juniper')] };
    await s.does('POST /api/people/:id/move', 'juniper', move);
    await s.next('juniper', 'end_emby');
    await s.pass(3 * 24 * 60);
    await cannotEnd('juniper');
    expect(s.isOn('emby', 'juniper')).toBe(true);
    expect(s.isOn('emby', 'shut_door')).toBe(true);
  }, 60_000);
});

describe('R7. A last copy that waits', () => {
  it('still brings the last days of somebody who was turned off meanwhile', async () => {
    await start(withFiles);
    await s.files();
    const { ends, more } = await endsEmby('juniper');
    const accounts = s.ids('jellyfin', 'juniper');
    await s.does('POST /api/people/:id/turn-off', 'juniper', { accounts });
    expect(s.isOn('jellyfin', 'juniper')).toBe(false);
    await s.nextEmbyFile();
    expect(await s.t.ended(ends.id)).toMatchObject({ state: 'done' });
    expect(s.watched('jellyfin', 'juniper')).toEqual(expect.arrayContaining([...more]));
    expect(s.isOn('jellyfin', 'juniper')).toBe(false);
  }, 60_000);

  it('is cancelled by "Not theirs", and copies nothing', async () => {
    await start(withFiles);
    await s.files();
    const { ends, more } = await endsEmby('juniper');
    const { id } = s.t.person('juniper');
    const body = { seen: s.t.seen('juniper'), account: s.t.account('emby', 'juniper').id };
    expect((await s.ask('POST /api/people/:id/not-theirs', body, { id })).status).toBe(200);
    expect(s.t.work(ends.id)).toMatchObject({ state: 'stopped', code: 'stopped_by_owner' });
    await s.nextEmbyFile();
    for (const title of more) expect(s.watched('jellyfin', 'juniper')).not.toContain(title);
  }, 60_000);
});

describe('R8. Work that stopped before anything was sent', () => {
  it('is tried again when the owner asks for it', async () => {
    await start();
    await s.switchOn('turn_off');
    s.roles('bramble');
    await s.pass(5);
    const emby = down('emby');
    await s.pass(16);
    await s.pass(61);
    const [work] = s.t
      .records()
      .view()
      .work.filter(({ kind }) => kind === 'turn_off');
    expect(work).toMatchObject({ state: 'stopped' });
    expect(s.wrote()).toEqual([]);
    expect((await s.need('bramble', 'work_stopped')).answers).toContain('again');
    emby.remove();
    expect((await s.about('bramble', 'again', work!.id)).status).toBe(202);
    expect(s.wrote()).toEqual(['emby set_policy bramble']);
    expect(s.t.work(work!.id).state).toBe('done');
  }, 30_000);
});

describe('R9. A reading that finds the new account before its make is settled', () => {
  it('offers it to nobody, and the work finishes with the same account', async () => {
    await start();
    s.world.inject({ service: 'jellyfin', call: 'make_account', fault: { kind: 'lost' } });
    const proof = s.world.inject({
      service: 'jellyfin',
      call: 'sign_in',
      times: Infinity,
      when: ({ target }) => target === 'pepper_moth',
      fault: { kind: 'status', status: 503 },
    });
    const work = await s.makes('pepper_moth', 1);
    await s.pass(5);
    expect(s.t.account('jellyfin', 'pepper_moth')).toMatchObject({ person_id: null });
    const list = (await s.ask('GET /api/matches')).body;
    expect(JSON.stringify([list.same_name, list.guesses, list.rest])).not.toContain('pepper_moth');
    proof.remove();
    await s.pass(5);
    expect(await s.t.ended(work.id)).toMatchObject({ state: 'done' });
    const { accounts } = s.t.records().view();
    const theirs = accounts.filter(({ name }) => name === 'pepper_moth');
    expect(theirs).toHaveLength(1);
    expect(theirs[0]).toMatchObject({ person_id: s.t.person('pepper_moth').id, slot: 1 });
    expect(s.logins('pepper_moth')).toEqual(['pepper_moth']);
  }, 30_000);
});

describe('R11. A Jellyfin backup without a known result', () => {
  it('does not keep Emby’s history from being read, neither at once nor after a restart', async () => {
    await start(withFiles);
    s.world.inject({
      service: 'jellyfin',
      call: 'make_backup',
      fault: { kind: 'lost', applied: false },
    });
    await s.ask('POST /api/backups/run', { file: 'jellyfin' });
    const attempt = async () => (await s.settings()).backups.status.jellyfin.attempt;
    await s.t.until(async () => (await attempt()) !== null, 10_000);
    await s.pass(35);
    await s.t.until(async () => (await attempt())?.uncertain === true, 20_000);
    await s.file('emby_history');
    expect(await attempt()).toMatchObject({ uncertain: true });
    await s.restart();
    expect(await attempt()).toMatchObject({ uncertain: true });
    await s.nextEmbyFile();
    expect(await attempt()).toMatchObject({ uncertain: true });
    expect((await s.state()).needs.map(({ code }) => code)).toContain('backup_stuck');
  }, 60_000);
});

describe('R12. The number of a plan is a number of slots', () => {
  it('keeps the only slot in use, and brings back both accounts in it', async () => {
    await start({ unanswered: true });
    const { id: person_id } = s.t.person('juniper');
    const links = (['emby', 'jellyfin'] as const).map((server) => ({
      account: s.t.account(server, 'juniper').id,
      person_id,
      slot: 2,
    }));
    s.roles('juniper', 'galleon');
    await s.pass(5);
    const { seen } = (await s.ask('GET /api/matches')).body;
    const accept = await s.ask('POST /api/matches/accept', { seen, links });
    expect(accept.body.results.map(({ refusal }) => refusal)).toEqual([null, null]);
    await s.switchOn('turn_off');
    s.roles('juniper', 'sloop');
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote()).toEqual([]);

    s.roles('juniper');
    await s.pass(5);
    await s.pass(16);
    expect(s.wrote().sort()).toEqual(['emby set_policy juniper', 'jellyfin set_policy juniper']);
    s.roles('juniper', 'sloop');
    await s.pass(5);
    const { facts } = await s.need('juniper', 'qualifies_again');
    expect(facts.accounts.map(({ server }) => server).sort()).toEqual(['emby', 'jellyfin']);
    const accounts = facts.accounts.map(({ id }) => id);
    await s.does('POST /api/people/:id/turn-on', 'juniper', { accounts });
    expect(s.isOn('emby', 'juniper') && s.isOn('jellyfin', 'juniper')).toBe(true);
  }, 30_000);
});

describe('R13. Somebody whom the owner turned off', () => {
  it('needs nothing and has no next step, and can be turned on by hand', async () => {
    await start();
    const accounts = [...s.ids('emby', 'juniper'), ...s.ids('jellyfin', 'juniper')];
    await s.does('POST /api/people/:id/turn-off', 'juniper', { accounts });
    await s.pass(5);
    const page = await s.t.page('juniper');
    expect(page).toMatchObject({ needs: [], next: [] });
    expect(page.by_hand.map(({ code }) => code)).toContain('turn_on');

    // Whoever does not pay any more and was turned off has free access as something rare.
    await s.switchOn('turn_off');
    s.roles('marlowe');
    await s.pass(5);
    await s.pass(16);
    const gone = await s.t.page('marlowe');
    expect(gone).toMatchObject({ needs: [], next: [] });
    expect(gone.by_hand.map(({ code }) => code)).toContain('give_free');
  }, 30_000);
});

describe('R14. A server that is down', () => {
  it('keeps neither the other server nor other people waiting', async () => {
    await start();
    await s.switchOn('turn_off');
    s.roles('juniper');
    await s.pass(5);
    const emby = down('emby');
    await s.pass(16);
    expect(s.isOn('jellyfin', 'juniper')).toBe(false);
    expect(s.isOn('emby', 'juniper')).toBe(true);
    // The rest of it waits for Emby. An account is made for somebody else meanwhile.
    expect((await s.makes('pepper_moth', 1)).state).toBe('done');
    expect(s.logins('pepper_moth')).toEqual(['pepper_moth']);
    emby.remove();
    await s.pass(10);
    expect(s.isOn('emby', 'juniper')).toBe(false);
  }, 30_000);
});
