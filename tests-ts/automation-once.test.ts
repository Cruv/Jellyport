/**
 * Automation acts once for each change (F), whatever becomes of it: a failure, somebody else's hand,
 * the owner's own work, or a stop of the app in the middle. And an observe-only start asks for
 * nothing. With the real records, readings, settings and engine, against the pretend servers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAutomation } from '../server/automation.js';
import { PAID, startAutomation, type AutomationWorld } from './fixtures/automation.js';

vi.setConfig({ testTimeout: 60_000 });

let app: AutomationWorld;
let again: readonly 'set_policy'[] = [];
afterEach(async () => {
  await app.close({ again });
  again = [];
});

describe('the three loops', () => {
  it('asks once for a make that fails, and then the owner', async () => {
    app = await startAutomation();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    app.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'status', status: 403 },
    });
    await app.look(1);
    expect(app.automatic()).toEqual([expect.stringMatching(/^make late_reed stopped /)]);
    const tries = app.work.arrived('make_account');
    await app.look(1);
    await app.look(16);
    await app.restart();
    await app.look(60);
    expect(app.work.arrived('make_account')).toBe(tries);
    expect(app.automatic()).toHaveLength(1);
    expect(app.askedAbout('late_reed')).toEqual(['work_stopped']);
  });

  it('makes no second account when the first was deleted in Jellyfin', async () => {
    app = await startAutomation();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    await app.look(1);
    expect(app.made()).toEqual(['late_reed']);
    app.world.jellyfin.state.accounts.delete(app.live('jellyfin', 'late_reed').id);
    await app.look(1);
    await app.look(16);
    expect(app.row('jellyfin', 'late_reed').missing_since).not.toBeNull();
    expect(app.made()).toEqual(['late_reed']);
    expect(app.automatic()).toEqual(['make late_reed done']);
  });

  it('turns nobody off again who was turned on elsewhere, and asks', async () => {
    app = await startAutomation();
    app.switchOn('turn_off');
    app.pays('juniper');
    await app.look(1);
    await app.look(16);
    app.live('jellyfin', 'juniper').policy.IsDisabled = false;
    await app.look(1);
    await app.look(16);
    await app.look(60);
    expect(app.switched()).toEqual(['jellyfin juniper off', 'emby juniper off']);
    expect(app.askedAbout('juniper')).toEqual(['lost_plan']);
  });
});

describe('one change', () => {
  it('is new when a plan is lost, back and lost again', async () => {
    app = await startAutomation();
    app.switchOn('turn_off');
    app.pays('bramble');
    await app.look(1);
    await app.look(16);
    app.pays('bramble', 'sloop');
    await app.look(16);
    // Turning on is never automatic.
    expect(app.switched()).toEqual(['emby bramble off']);
    expect(app.askedAbout('bramble')).toEqual(['qualifies_again']);
    app.live('emby', 'bramble').policy.IsDisabled = false;
    await app.look(1);
    app.pays('bramble');
    await app.look(1);
    await app.look(16);
    expect(app.switched()).toEqual(['emby bramble off', 'emby bramble off']);
    again = ['set_policy'];
  });

  it('is used up when everything of theirs was off already', async () => {
    app = await startAutomation();
    app.switchOn('turn_off');
    app.pays('bramble');
    app.live('emby', 'bramble').policy.IsDisabled = true;
    await app.look(1);
    await app.look(16);
    expect(app.automatic()).toEqual(['turn_off bramble done changed']);
    // Weeks later somebody turns it on. That is asked about, and not undone.
    app.live('emby', 'bramble').policy.IsDisabled = false;
    await app.look(20 * 24 * 60);
    await app.look(16);
    expect(app.switched()).toEqual([]);
    expect(app.askedAbout('bramble')).toEqual(['lost_plan']);
  });

  it('does not turn off what the owner left on', async () => {
    app = await startAutomation({ crew: 4 });
    app.switchOn('turn_off');
    for (const name of ['crew101', 'crew102', 'crew103', 'juniper']) app.pays(name);
    await app.look(1);
    await app.look(16);
    const left = app.links.leave({
      person_id: app.person('juniper').id,
      seen: app.seen('juniper'),
      question: 'lost_plan',
      work_id: null,
    });
    expect(left.ok).toBe(true);
    await app.look(16);
    await app.look(48 * 60);
    expect(app.switched()).toEqual([]);
    expect(app.isOff('jellyfin', 'juniper')).toBe(false);
  });

  it('is the owner’s when he made the accounts himself', async () => {
    app = await startAutomation();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    vi.setSystemTime(Date.now() + 60_000);
    await app.read();
    app.work.make('late_reed', 1);
    // His work is open, so there is nothing to write yet.
    await app.automation();
    expect(app.automatic()).toEqual([]);
    await app.work.settle();
    await app.look(1);
    expect(app.made()).toEqual(['late_reed']);
    expect(app.automatic()).toEqual([]);
  });

  it('starts no make when an account is unlinked long after it', async () => {
    app = await startAutomation();
    app.pays('juniper');
    await app.look(1);
    app.switchOn('make');
    app.pays('juniper', 'sloop');
    await app.look(1);
    for (const server of ['jellyfin', 'emby'] as const) {
      await app.look(24 * 60);
      const answer = app.links.notTheirs({
        person_id: app.person('juniper').id,
        account: app.row(server, 'juniper').id,
        seen: app.seen('juniper'),
      });
      expect(answer.ok).toBe(true);
    }
    app.answerAllAs('aunt_rosalind');
    await app.look(1);
    expect(app.automatic()).toEqual([]);
    expect(app.made()).toEqual([]);
  });

  it('leaves the rest unmade when the plan ends in the middle, and turns off what was made', async () => {
    app = await startAutomation();
    app.switchOn('make');
    app.switchOn('turn_off');
    app.join('late_reed', [...PAID, 'brigantine']);
    vi.setSystemTime(Date.now() + 60_000);
    await app.read();
    const reached = app.work.stall('apply_template', 'before');
    await app.automation();
    await reached;
    app.pays('late_reed');
    await app.restart();
    await app.look(1);
    await app.look(16);
    // Until the lost answer is settled the make is open, and the turn-off waits behind it.
    await app.look(5);
    expect(app.made()).toEqual(['late_reed']);
    expect(app.isOff('jellyfin', 'late_reed')).toBe(true);
  });
});

describe('older work of the owner (2.6 reviews, case 3a)', () => {
  it.each([
    ['the smaller plan', 'brigantine'],
    ['the bigger plan again', 'galleon'],
  ] as const)('turns on nothing that the question does not show, with %s', async (_, plan) => {
    app = await startAutomation();
    app.switchOn('turn_off');
    // He wants the second and the third account on, and Emby refuses.
    const names = ['fenwick_2', 'fenwick_3'];
    for (const name of names) app.live('emby', name).policy.IsDisabled = true;
    await app.look(1);
    app.world.inject({
      service: 'emby',
      call: 'set_policy',
      fault: { kind: 'status', status: 403 },
      times: 2,
    });
    const older = app.work.create({
      person_id: app.person('fenwick').id,
      kind: 'turn_on',
      asked: { accounts: names.map((name) => app.row('emby', name).id) },
      by: 'owner',
      request_id: 'turn-on-two',
    });
    await app.work.settle();
    expect(app.work.work(older).state).toBe('stopped');
    // Somebody turns the third on in Emby, and then a decrease leaves it uncovered.
    app.live('emby', 'fenwick_3').policy.IsDisabled = false;
    app.pays('fenwick', 'brigantine');
    await app.look(1);
    await app.look(16);
    expect(app.automatic()).toEqual(['turn_off fenwick done']);
    app.pays('fenwick', plan);
    await app.look(1);

    const need = app.questions().find(({ code }) => code === 'work_stopped');
    expect(need).toMatchObject({
      facts: { work_id: older, accounts: [{ name: 'fenwick_2' }] },
      answers: ['again', 'leave'],
    });
    const before = app.switched().length;
    expect(app.work.engine.again(older, null).ok).toBe(true);
    await app.work.settle();
    await app.look(1);
    await app.look(16);
    expect(app.switched().slice(before)).toEqual(['emby fenwick_2 on']);
    expect(app.isOff('emby', 'fenwick_3')).toBe(true);
    expect(app.askedAbout('fenwick')).toEqual(plan === 'galleon' ? ['qualifies_again'] : []);
    expect(app.automatic()).toHaveLength(1);
  });
});

/** The engine asks the same again. Here it is not told, so what is seen is what automation wrote. */
describe('without the engine', () => {
  const alone = () => startAutomation({ automation: { run_work: () => {} } });
  const decide = async (minutes: number) => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
    await app.read();
    await app.automation();
  };

  it('passes over whom the owner left without accounts', async () => {
    app = await alone();
    const { id: person_id } = app.person('pepper_moth');
    const seen = app.seen('pepper_moth');
    app.links.leave({ person_id, seen, question: 'accounts_owed', work_id: null });
    app.switchOn('make');
    app.pays('pepper_moth');
    await decide(1);
    app.pays('pepper_moth', 'brigantine');
    await decide(1);
    expect(app.automatic()).toEqual(['make pepper_moth done left_alone']);
  });

  it('passes over a loss that the owner left', async () => {
    app = await alone();
    app.switchOn('turn_off');
    app.pays('juniper');
    await decide(1);
    const { id: person_id, qualifies_changed_at } = app.person('juniper');
    app.records.change((change) =>
      change.saveAnswer({
        person_id,
        question: 'lost_plan',
        fact: qualifies_changed_at!,
        at: new Date().toISOString(),
      }),
    );
    await decide(16);
    expect(app.automatic()).toEqual(['turn_off juniper done left_alone']);
  });

  it('passes over everybody while an account has no answer', async () => {
    app = await alone();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    app.world.emby.state.add({ name: 'late_reed' });
    await decide(1);
    expect(app.automatic()).toEqual(['make late_reed done matching_open']);
  });

  it('leaves a change to the owner whose own make for it stopped', async () => {
    app = await startAutomation();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    vi.setSystemTime(Date.now() + 60_000);
    await app.read();
    app.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: { kind: 'status', status: 403 },
    });
    const own = app.work.make('late_reed', 1);
    await app.work.settle();
    expect(app.work.work(own).state).toBe('stopped');
    await app.look(1);
    expect(app.automatic()).toEqual(['make late_reed done changed']);
    expect(app.made()).toEqual([]);
    expect(app.askedAbout('late_reed')).toEqual(['work_stopped']);
  });
});

describe('a stop in the middle', () => {
  it('sends nothing twice when the app ends after a request', async () => {
    app = await startAutomation();
    app.switchOn('turn_off');
    app.pays('juniper');
    await app.look(1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    const reached = app.work.stall('turn_off', 'after');
    await app.automation();
    await reached;
    await app.restart();
    await app.look(1);
    await app.look(16);
    expect(app.switched().sort()).toEqual(['emby juniper off', 'jellyfin juniper off']);
    expect(app.automatic()).toEqual(['turn_off juniper done']);
  });

  it('leaves each person decided or not, and the rest follows', async () => {
    app = await startAutomation({ crew: 3 });
    app.switchOn('turn_off');
    let left = Infinity;
    const run = createAutomation({
      records: {
        view: () => app.records.view(),
        change: (write) => {
          if (left-- <= 0) throw new Error('The process is gone.');
          return app.records.change(write);
        },
      },
      observe_only: false,
      run_work: () => {},
      unanswered: () => 0,
      log: () => {},
    });
    for (const name of ['crew101', 'crew102', 'crew103']) app.pays(name);
    await app.look(1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    left = 1;
    await run();
    expect(app.automatic()).toEqual(['turn_off crew101 waiting']);
    await app.restart();
    await app.look(1);
    expect(app.automatic()).toEqual([
      'turn_off crew101 done',
      'turn_off crew102 done',
      'turn_off crew103 done',
    ]);
    expect(app.switched()).toHaveLength(3);
  });
});

describe('an observe-only start', () => {
  it('writes no work and passes nothing over, with everything connected and both switches on', async () => {
    app = await startAutomation({ crew: 5 });
    app.switchOn('make');
    app.switchOn('turn_off');
    for (const name of ['crew101', 'crew102', 'crew103', 'crew104']) app.pays(name);
    await app.look(1);
    await app.look(16);
    const before = app.automatic();
    expect(before).toHaveLength(4);
    await app.restart({ observe_only: true });
    app.pays('crew101', 'sloop'); // Held, and without a reason now.
    app.pays('juniper');
    app.join('late_reed', [...PAID, 'sloop']);
    const history = app.records.view().work;
    await app.look(1);
    await app.look(16);
    expect(app.records.setting('switches').make.on_since).not.toBeNull();
    expect(app.records.view().work).toEqual(history);
    expect(app.automatic()).toEqual(before);
    expect(app.made()).toEqual([]);
    expect(app.switched()).toEqual([]);
  });

  it('asks neither the records nor the engine', async () => {
    app = await startAutomation();
    const change = vi.fn();
    const run_work = vi.fn();
    app.switchOn('make');
    app.switchOn('turn_off');
    const run = createAutomation({
      records: { view: () => app.records.view(), change },
      observe_only: true,
      run_work,
      unanswered: () => 0,
    });
    app.pays('juniper');
    app.join('late_reed', [...PAID, 'sloop']);
    await app.read();
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    await run();
    expect(change).not.toHaveBeenCalled();
    expect(run_work).not.toHaveBeenCalled();
  });
});

describe('the readings', () => {
  it('call it after a reading that began by itself, and the engine works', async () => {
    app = await startAutomation();
    app.switchOn('make');
    await app.restart();
    app.readings.start();
    app.join('late_reed', [...PAID, 'sloop']);
    await vi.waitFor(() => expect(app.made()).toEqual(['late_reed']), { timeout: 20_000 });
    await app.work.engine.idle();
    expect(app.automatic()).toEqual(['make late_reed done']);
  });
});
