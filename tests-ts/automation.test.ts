/**
 * Automation (F): when it acts and when it does not. With the real records, readings, settings and
 * engine, against the pretend servers. After every test nothing was written twice.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PAID,
  startAutomation,
  type AutomationWorld,
  type AutomationWorldOptions,
} from './fixtures/automation.js';

vi.setConfig({ testTimeout: 60_000 });

let app: AutomationWorld;
let again: readonly 'set_commands'[];
const start = async (options?: AutomationWorldOptions) => {
  again = [];
  app = await startAutomation(options);
};
afterEach(() => app.close({ again }));
const bothOn = () => {
  app.switchOn('make');
  app.switchOn('turn_off');
};
const nothing = () => {
  expect(app.automatic()).toEqual([]);
  expect(app.made()).toEqual([]);
  expect(app.switched()).toEqual([]);
};

describe('a start, a baseline and a switch', () => {
  it('does nothing at the first complete reading, whoever pays or not', async () => {
    await start();
    await app.look();
    await app.look(20);
    nothing();
    // `pepper_moth` pays without an account, `old_tide` is on without a plan.
    expect(app.askedAbout('pepper_moth')).toEqual(['accounts_owed']);
  });

  it('does nothing because a switch was turned on, nor because of what was true before', async () => {
    await start();
    // Lost and began before the switch, and confirmed only after it.
    app.pays('juniper');
    app.join('early_reed', [...PAID, 'sloop']);
    await app.look(1);
    bothOn();
    await app.look();
    await app.look(16);
    await app.look(60);
    nothing();
    // The owner is asked, and decides.
    expect(app.askedAbout('juniper')).toEqual(['lost_plan']);
    expect(app.askedAbout('early_reed')).toEqual(['accounts_owed']);
  });

  it('asks only while a switch is off', async () => {
    await start();
    app.switchOn('make');
    app.pays('juniper');
    await app.look(1);
    await app.look(16);
    nothing();
    expect(app.askedAbout('juniper')).toEqual(['lost_plan']);

    app.switchOff('make');
    app.switchOn('turn_off');
    app.join('late_reed', [...PAID, 'sloop']);
    await app.look(1);
    await app.look(16);
    nothing();
    expect(app.askedAbout('late_reed')).toEqual(['accounts_owed']);
  });

  it('starts anew when a switch was off and on again', async () => {
    await start();
    bothOn();
    app.pays('juniper');
    app.join('late_reed', [...PAID, 'sloop']);
    await app.readings.run('discord');
    app.switchOff('make');
    app.switchOff('turn_off');
    vi.setSystemTime(Date.now() + 1000);
    bothOn();
    await app.look(1);
    await app.look(16);
    nothing();
  });

  it('acts on nothing before a reading of its own process', async () => {
    await start();
    bothOn();
    app.pays('juniper');
    await app.look(1);
    vi.setSystemTime(Date.now() + 20 * 60_000);
    await app.readings.run('discord');
    // It is confirmed, and the app stops before it is decided.
    await app.restart();
    await app.automation();
    await app.work.settle();
    nothing();
    await app.look(1);
    expect(app.automatic()).toEqual(['turn_off juniper done']);
    expect(app.switched()).toEqual(['jellyfin juniper off', 'emby juniper off']);
  });
});

describe('who starts to pay', () => {
  it('gets the accounts of the plan and one login for each, with names nobody typed', async () => {
    await start();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'brigantine']);
    await app.look(1);
    await app.look(1);
    await app.look(30);
    expect(app.automatic()).toEqual(['make late_reed done']);
    expect(app.made()).toEqual(['late_reed', 'late_reed_2']);
    expect(app.work.delivered('late_reed')).toEqual(['late_reed', 'late_reed_2']);
    const [work] = app.workOf('late_reed');
    expect(work).toMatchObject({
      by: 'automatic',
      occasion: app.person('late_reed').qualifies_changed_at,
      facts: {
        asked: {
          accounts: [
            { slot: 1, typed_name: null },
            { slot: 2, typed_name: null },
          ],
        },
      },
    });
  });

  it('gets them once, whatever the order of the roles and across a restart', async () => {
    await start();
    app.switchOn('make');
    app.join('late_reed');
    await app.look(1);
    app.has('late_reed', 'sloop');
    await app.look(1);
    app.has('late_reed', 'sloop', 'tos');
    await app.look(1);
    nothing();
    await app.restart();
    app.has('late_reed', 'tos', 'verified', 'sloop');
    await app.look(1);
    await app.restart();
    await app.look(1);
    app.has('late_reed', 'sloop', 'verified', 'tos');
    await app.look(1);
    expect(app.automatic()).toEqual(['make late_reed done']);
    expect(app.made()).toEqual(['late_reed']);
    expect(app.work.delivered('late_reed')).toEqual(['late_reed']);
  });

  it.each(['on', 'off', 'missing'] as const)(
    'gets none while an account of theirs is there: %s',
    async (state) => {
      await start();
      app.pays('juniper');
      await app.look(1);
      app.switchOn('make');
      const live = app.live('jellyfin', 'juniper');
      if (state === 'off') live.policy.IsDisabled = true;
      if (state === 'missing') {
        app.world.jellyfin.state.accounts.delete(live.id);
        app.world.emby.state.accounts.delete(app.live('emby', 'juniper').id);
      }
      app.pays('juniper', 'sloop');
      await app.look(1);
      await app.look(16);
      nothing();
    },
  );

  it('gets none after "leave it", and it is written down once', async () => {
    await start();
    // Pays, has nothing, and the owner leaves it.
    const left = app.links.leave({
      person_id: app.person('pepper_moth').id,
      seen: app.seen('pepper_moth'),
      question: 'accounts_owed',
      work_id: null,
    });
    expect(left.ok).toBe(true);
    app.switchOn('make');
    app.pays('pepper_moth');
    await app.look(1);
    app.pays('pepper_moth', 'brigantine');
    await app.look(1);
    await app.look(1);
    expect(app.automatic()).toEqual(['make pepper_moth done left_alone']);
    expect(app.made()).toEqual([]);
    expect(app.ended('pepper_moth')).toEqual(['make done left_alone']);
    expect(app.askedAbout('pepper_moth')).toEqual([]);
  });

  it.each(['Late_Reed', 'LATE_REED_3'])(
    'gets none while %s has no answer, nor when the list is closed',
    async (name) => {
      await start();
      app.switchOn('make');
      // Somebody else has the name, so nobody knows whose it is.
      app.join('late_reed', [...PAID, 'sloop']);
      app.world.emby.state.add({ name });
      app.join('other_reed', [...PAID, 'sloop']);
      await app.look(1);
      expect(app.automatic().sort()).toEqual([
        'make late_reed done matching_open',
        'make other_reed done matching_open',
      ]);
      app.answerAll();
      await app.look(1);
      await app.look(30);
      expect(app.made()).toEqual([]);
      expect(app.automatic()).toHaveLength(2);
      expect(app.askedAbout('other_reed')).toEqual(['accounts_owed']);
    },
  );

  it('gets none when an unanswered account appears just before the make', async () => {
    await start();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    vi.setSystemTime(Date.now() + 60_000);
    await app.read();
    // After every reading, and before the engine reads both lists again.
    app.world.emby.state.add({ name: 'LATE_REED' });
    await app.automation();
    await app.work.settle();
    expect(app.automatic()).toEqual(['make late_reed done matching_open']);
    expect(app.made()).toEqual([]);
  });

  it.each(['late_reed', 'LATE_REED_2'])(
    'has nothing made beside an account named %s',
    async (name) => {
      await start();
      app.switchOn('make');
      app.world.jellyfin.state.add({ name });
      await app.read();
      app.answerAll(); // Somebody else's.
      app.join('late_reed', [...PAID, 'brigantine']);
      await app.look(1);
      await app.look(30);
      expect(app.made()).toEqual([]);
      expect(app.world.writes.filter(({ service }) => service !== 'discord')).toEqual([]);
      expect(app.automatic()).toEqual([expect.stringMatching(/^make late_reed stopped name_/)]);
      expect(app.questions().map(({ code }) => code)).toContain('work_stopped');
    },
  );

  it('gets nothing while Emby cannot be read, and then stops', async () => {
    await start();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    await app.world.emby.stop();
    await app.look(1, ['emby']);
    expect(app.made()).toEqual([]);
    expect(app.automatic()).toEqual(['make late_reed waiting']);
    await app.look(30, ['emby']);
    await app.look(31, ['emby']);
    expect(app.made()).toEqual([]);
    expect(app.automatic()[0]).toMatch(/^make late_reed stopped /);
    await app.world.emby.start();
    await app.look(5);
    expect(app.made()).toEqual([]);
    expect(app.automatic()).toHaveLength(1);
    expect(app.askedAbout('late_reed')).toEqual(['work_stopped']);
  });

  it('gets nothing when the switch goes off, or the plan ends, before the make', async () => {
    await start();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    app.join('other_reed', [...PAID, 'sloop']);
    vi.setSystemTime(Date.now() + 60_000);
    await app.read();
    app.pays('late_reed');
    await app.automation();
    app.switchOff('make');
    await app.work.settle();
    expect(app.made()).toEqual([]);
    expect(app.automatic().sort()).toEqual([
      'make late_reed done changed',
      'make other_reed done changed',
    ]);
  });
});

describe('who loses a plan', () => {
  it('is turned off on both servers after 15 minutes, and nobody else is', async () => {
    await start();
    app.switchOn('turn_off');
    app.pays('juniper');
    await app.look(1);
    await app.look(14);
    nothing();
    expect(app.askedAbout('juniper')).toEqual([]);
    await app.look(1);
    expect(app.switched()).toEqual(['jellyfin juniper off', 'emby juniper off']);
    const [work] = app.workOf('juniper');
    expect(work).toMatchObject({
      by: 'automatic',
      occasion: app.person('juniper').qualifies_changed_at,
      facts: { asked: { because: 'plan' } },
    });
    expect(app.row('jellyfin', 'juniper').off_by).toBe('plan');
    expect(app.row('emby', 'juniper').off_by).toBe('plan');
    await app.look(16);
    await app.look(60);
    expect(app.automatic()).toEqual(['turn_off juniper done']);
  });

  it('is turned off after leaving the server', async () => {
    await start();
    app.switchOn('turn_off');
    app.world.discord.leave('juniper');
    await app.look(1);
    await app.look(16);
    expect(app.switched()).toEqual(['jellyfin juniper off', 'emby juniper off']);
  });

  it('loses only what a smaller plan leaves uncovered', async () => {
    await start();
    app.switchOn('turn_off');
    app.pays('fenwick', 'sloop');
    await app.look(1);
    await app.look(16);
    expect(app.switched().sort()).toEqual(['emby fenwick_2 off', 'emby fenwick_3 off']);
    expect(app.isOff('emby', 'fenwick')).toBe(false);
    expect(app.isOff('jellyfin', 'fenwick')).toBe(false);
  });

  it('loses nothing through a lower number in Setup', async () => {
    await start();
    app.switchOn('turn_off');
    await app.numbers({ galleon: 1 });
    await app.look(1);
    await app.look(16);
    nothing();
  });

  it('stays on when a plan is there again before it is confirmed', async () => {
    await start();
    app.switchOn('turn_off');
    app.pays('juniper');
    await app.look(1);
    app.pays('juniper', 'brigantine');
    await app.look(8);
    app.pays('juniper');
    await app.look(8);
    await app.look(8);
    nothing();
  });

  it('stays on when only the fresh look shows a plan', async () => {
    await start();
    app.switchOn('turn_off');
    app.pays('juniper');
    await app.look(1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    app.pays('juniper', 'sloop');
    await app.automation();
    await app.work.settle();
    expect(app.switched()).toEqual([]);
    expect(app.automatic()).toEqual(['turn_off juniper done changed']);
  });

  it('stays on with free access, also after leaving and when it is given at the last moment', async () => {
    await start();
    app.switchOn('turn_off');
    app.work.keep('juniper', 'free');
    app.world.discord.leave('juniper');
    app.pays('bramble');
    await app.look(1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    await app.automation();
    app.work.keep('bramble', 'free');
    await app.work.settle();
    expect(app.switched()).toEqual([]);
    expect(app.automatic()).toEqual(['turn_off bramble done changed']);
  });

  it('stays on through a role swap over a few minutes', async () => {
    await start();
    app.switchOn('turn_off');
    for (const name of ['juniper', 'bramble', 'cobalt', 'lantern']) app.pays(name);
    await app.look(1);
    for (const name of ['juniper', 'bramble', 'cobalt', 'lantern']) app.pays(name, 'brigantine');
    await app.look(5);
    await app.look(16);
    nothing();
  });

  it('has nobody turned off by a role that is deleted in Discord', async () => {
    await start();
    bothOn();
    app.world.discord.deleteRole('sloop');
    for (const { id } of app.world.discord.gateway.members.values()) {
      const member = app.world.discord.gateway.members.get(id)!;
      member.roles = member.roles.filter((role) => role !== app.world.discord.roles.sloop);
    }
    await app.look(1, ['discord']);
    await app.look(16, ['discord']);
    await app.look(60, ['discord']);
    nothing();
  });

  it('is not decided about while the last reading failed, although it is confirmed', async () => {
    await start();
    app.switchOn('turn_off');
    app.pays('juniper');
    await app.look(1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    app.world.discord.deleteRole('verified');
    await app.look(1, ['discord']);
    nothing();
  });

  it('is not decided about without a baseline', async () => {
    await start();
    app.switchOn('turn_off');
    app.pays('juniper');
    await app.look(1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    app.records.change((change) => {
      const reading = change.view().readings.discord!;
      change.saveReading({ ...reading, baseline_at: null });
    });
    await app.automation();
    await app.work.settle();
    nothing();
  });

  it('is not known with two plan roles', async () => {
    await start();
    bothOn();
    app.pays('juniper');
    await app.look(1);
    app.has('juniper', ...PAID, 'sloop', 'galleon');
    await app.look(16);
    await app.look(16);
    nothing();
  });

  it('has nobody turned off by a member list that is not whole', async () => {
    await start();
    app.switchOn('turn_off');
    app.world.discord.gateway.faults.incompleteRoster = true;
    for (const minutes of [1, 16, 16]) await app.look(minutes, ['discord']);
    nothing();
    app.world.discord.gateway.faults.incompleteRoster = false;
    // The Discord module connects anew after such a list, and each connection says this.
    again = ['set_commands'];
  });

  it('stays on while the fresh look at the member fails, and it is tried again', async () => {
    await start();
    app.switchOn('turn_off');
    app.pays('bramble');
    await app.look(1);
    const fault = app.world.inject({
      service: 'discord',
      call: 'member',
      fault: { kind: 'status', status: 503 },
    });
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    await app.automation();
    await app.work.engine.idle();
    expect(fault.hits).toBe(1);
    expect(app.switched()).toEqual([]);
    expect(app.automatic()).toEqual(['turn_off bramble waiting']);
    await app.look(5);
    expect(app.switched()).toEqual(['emby bramble off']);
  });

  it.each(['loses the link', 'gets free access', 'has the switch turned off'] as const)(
    'stays on who %s while the member is read',
    async (answer) => {
      await start();
      app.switchOn('turn_off');
      app.pays('bramble');
      await app.look(1);
      const { id: person_id } = app.person('bramble');
      const fault = app.world.inject({
        service: 'discord',
        call: 'member',
        fault: {
          kind: 'meanwhile',
          when: 'before',
          do: () => {
            const seen = app.seen('bramble');
            if (answer === 'has the switch turned off') app.switchOff('turn_off');
            else if (answer === 'gets free access') app.work.keep('bramble', 'free');
            else {
              const account = app.row('emby', 'bramble').id;
              // His answer has to wait for open work. A link that is gone all the same counts.
              const refused = app.links.notTheirs({ person_id, seen, account });
              expect(refused).toMatchObject({ ok: false, refusal: { code: 'busy' } });
              app.records.change((change) => change.unlinkAccount(account));
            }
          },
        },
      });
      await app.look(16);
      expect(fault.hits).toBe(1);
      expect(app.switched()).toEqual([]);
      expect(app.isOff('emby', 'bramble')).toBe(false);
      // What the owner saved stands.
      expect(app.person('bramble').keep).toBe(answer === 'gets free access' ? 'free' : 'plan');
      const { person_id: whose } = app.row('emby', 'bramble');
      expect(whose).toBe(answer === 'loses the link' ? null : person_id);
      await app.look(16);
      expect(app.switched()).toEqual([]);
    },
  );

  it('has nobody touched who has no person', async () => {
    await start();
    bothOn();
    app.world.jellyfin.state.add({ name: 'unknown_to_all' });
    await app.look(1);
    await app.look(16);
    nothing();
  });
});
