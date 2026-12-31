/**
 * The pause of automation (F): more than three people in a day are asked about first, for each switch
 * by itself. With the real records, readings, settings and engine, against the pretend servers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAutomation } from '../server/automation.js';
import type { RecordsView } from '../server/contracts.js';
import type { Switch } from '../server/http/answers.js';
import { matches } from '../server/people/matches.js';
import { needsOf, noticesOf, situationOf, worldOf } from '../server/people/questions.js';
import {
  PAID,
  startAutomation,
  type AutomationWorld,
  type PlanRole,
} from './fixtures/automation.js';
import { backups, CURRENT } from './fixtures/people-input.js';

vi.setConfig({ testTimeout: 60_000 });

let app: AutomationWorld;
let again: readonly 'set_policy'[] = [];
afterEach(async () => {
  await app.close({ again });
  again = [];
});

const crew = (from: number, count: number) =>
  Array.from({ length: count }, (_, n) => `crew${from + n}`);
const inState = (state: string) => app.automatic().filter((line) => line.includes(` ${state}`));
const off = () => app.switched().length;

/** The same for both switches: what makes it owed, and how many requests came of it. */
const SWITCHES = {
  turn_off: {
    begin: (names: readonly string[]) => names.forEach((name) => app.pays(name)),
    undo: (name: string) => app.pays(name, 'sloop'),
    done: off,
    question: 'lost_plan',
  },
  make: {
    // Not in Discord before.
    begin: (names: readonly string[]) =>
      names.forEach((name) => app.join(name.replace('crew', 'reed'), [...PAID, 'sloop'])),
    undo: (name: string) => app.pays(name.replace('crew', 'reed')),
    done: () => app.made().length,
    question: 'many_new',
  },
} as const;
const nameIn = (which: Switch, name: string) =>
  which === 'make' ? name.replace('crew', 'reed') : name;

/** Another automation beside that of the app, which meets errors. It is made before a reading. */
function failing(people: (view: RecordsView) => RecordsView['people'], change = 0) {
  const log: string[] = [];
  let changes = 0;
  const run = createAutomation({
    records: {
      change: (write) => {
        if (++changes === change) throw new Error('crew101 cannot be saved.');
        return app.records.change(write);
      },
      view: () => ({ ...app.records.view(), people: people(app.records.view()) }),
    },
    observe_only: false,
    run_work: () => app.work.engine.run(),
    unanswered: () => 0,
    log: (line) => log.push(line),
  });
  return { log, run };
}
const unreadable =
  (name: string) =>
  ({ people }: RecordsView) =>
    people.map((person) =>
      person.name !== name
        ? person
        : {
            ...person,
            get keep(): never {
              throw new TypeError(`${name} cannot be read.`);
            },
          },
    );
/** What the person's own page asks and says. */
const ownPage = (name: string) => {
  const view = app.records.view();
  const now = new Date().toISOString();
  const world = worldOf(view, matches(view, now), CURRENT, backups(), now);
  const it = situationOf(world, app.person(name));
  return { needs: needsOf(it), notices: noticesOf(it).map(({ code }) => code) };
};
/** "Leave it", for each of them. */
const leaveAll = (
  names: readonly string[],
  question: 'lost_plan' | 'accounts_owed' = 'lost_plan',
) => {
  for (const name of names) {
    const about = { person_id: app.person(name).id, seen: app.seen(name) };
    const answer = app.links.leave({ ...about, question, work_id: null });
    expect(answer.ok).toBe(true);
  }
};

/** The owner's answer that turns each of them off. */
const turnOffAll = async (names: readonly string[]) => {
  for (const name of names)
    app.work.create({
      person_id: app.person(name).id,
      kind: 'turn_off',
      asked: { accounts: [app.row('jellyfin', name).id], because: 'plan' },
      by: 'owner',
      request_id: `turn-off-${name}`,
    });
  await app.work.settle();
};

describe.each(['turn_off', 'make'] as const)('the pause of the switch %s', (which) => {
  const { begin, undo, done, question } = SWITCHES[which];

  it('acts on three', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn(which);
    begin(crew(101, 3));
    await app.look(1);
    await app.look(16);
    expect(done()).toBe(3);
    expect(inState('done')).toHaveLength(3);
  });

  it('holds four, asks one question, and everybody new joins them', async () => {
    app = await startAutomation({ crew: 8 });
    app.switchOn(which);
    begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toHaveLength(4);
    const asked = () => app.questions().filter(({ code }) => code === question);
    expect(asked()).toHaveLength(1);
    const { about } = asked()[0]!;
    expect(about.kind === 'people' && about.people).toHaveLength(4);

    begin(crew(105, 1));
    await app.look(1);
    await app.look(16);
    // Also when the day is over: somebody is still held.
    begin(crew(106, 1));
    await app.look(26 * 60);
    await app.look(16);
    await app.restart();
    await app.look(16);
    expect(inState('held')).toHaveLength(6);
    expect(asked()).toHaveLength(1);
    expect(done()).toBe(0);
  });

  it('holds the fourth of a day that comes slowly', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn(which);
    for (const name of crew(101, 4)) {
      begin([name]);
      await app.look(5 * 60);
      await app.look(16);
    }
    expect(done()).toBe(3);
    expect(inState('held')).toEqual([`${which} ${nameIn(which, 'crew104')} held`]);
  });

  it('counts a day, not longer', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn(which);
    begin(crew(101, 3));
    await app.look(1);
    await app.look(16);
    begin(crew(104, 1));
    await app.look(25 * 60);
    await app.look(16);
    expect(done()).toBe(4);
    expect(inState('held')).toEqual([]);
  });

  it('passes over held work whose reason is gone: one line, no question, nobody behind it', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn(which);
    begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    for (const name of crew(101, 4)) undo(name);
    await app.look(1);
    await app.look(1);
    expect(inState('done changed')).toHaveLength(4);
    expect(inState('held')).toEqual([]);
    for (const name of crew(101, 4)) {
      expect(app.ended(nameIn(which, name))).toEqual([`${which} done changed`]);
      expect(app.askedAbout(nameIn(which, name))).toEqual([]);
    }
    expect(done()).toBe(0);

    // Nobody is held any more, and those four count for nothing.
    begin(crew(105, 1));
    await app.look(1);
    await app.look(16);
    expect(done()).toBe(1);
  });

  it('passes over all held work when the switch goes off, and none of it comes back', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn(which);
    begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    app.switchOff(which);
    vi.setSystemTime(Date.now() + 1000);
    app.switchOn(which);
    await app.look(1);
    await app.look(16);
    expect(inState('done changed')).toHaveLength(4);
    expect(done()).toBe(0);
  });

  it('leaves the rest held when the owner leaves one', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn(which);
    begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    const name = nameIn(which, 'crew101');
    const answer = app.links.leave({
      person_id: app.person(name).id,
      seen: app.seen(name),
      question,
      work_id: null,
    });
    expect(answer.ok).toBe(true);
    await app.look(16);
    await app.look(16);
    expect(app.ended(name)).toEqual([`${which} done left_alone`]);
    expect(app.askedAbout(name)).toEqual([]);
    expect(inState('held')).toHaveLength(3);
    expect(done()).toBe(0);
  });
});

describe('the count', () => {
  it('goes by whoever is held, also when that is only one', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    for (const name of crew(101, 3)) app.pays(name, 'sloop');
    await app.look(1);
    expect(inState('held')).toHaveLength(1);
    // With this one there are two, and still nobody is touched while the first has no answer.
    SWITCHES.turn_off.begin(crew(105, 1));
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toEqual(['turn_off crew104 held', 'turn_off crew105 held']);
    expect(off()).toBe(0);
  });

  it('leaves out those whose change was used, although they are on again', async () => {
    app = await startAutomation({ crew: 5 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toHaveLength(4);
    // The owner turns them off himself, and somebody turns them on again in Jellyfin.
    await turnOffAll(crew(101, 4));
    for (const name of crew(101, 4)) app.live('jellyfin', name).policy.IsDisabled = false;
    SWITCHES.turn_off.begin(crew(105, 1));
    await app.look(1);
    await app.look(16);
    expect(app.switched().slice(4)).toEqual(['jellyfin crew105 off']);
    expect(inState('held')).toEqual([]);
  });
});

describe('held people who have two plan roles', () => {
  const twoRoles = (name: string) => app.has(name, ...PAID, 'sloop', 'galleon');

  describe.each(['turn_off', 'make'] as const)('%s', (which) => {
    const { begin, undo, done, question } = SWITCHES[which];
    const names = crew(101, 4).map((name) => nameIn(which, name));
    const held = names.map((name) => `${which} ${name} held`);
    const isAsked = () => app.questions().some(({ code }) => code === question);
    const hold = async () => {
      app = await startAutomation({ crew: 6 });
      app.switchOn(which);
      begin(crew(101, 4));
      await app.look(1);
      await app.look(16);
      for (const name of names) twoRoles(name);
      await app.look(1);
      expect(inState('held')).toEqual(held);
    };

    it('stay held, hold nobody new, and are asked about again after it', async () => {
      await hold();
      // No question anywhere, and a notice says why.
      expect(ownPage(names[0]!)).toEqual({ needs: [], notices: ['two_plan_roles'] });
      expect(isAsked()).toBe(false);
      begin(crew(105, 1));
      await app.look(1);
      await app.look(16);
      expect(done()).toBe(1);
      expect(inState('held')).toEqual(held);
      for (let day = 0; day < 7; day++) await app.look(24 * 60);
      expect(inState('held')).toEqual(held);
      begin(crew(106, 1));
      await app.look(1);
      await app.look(16);
      expect(done()).toBe(2);
      expect(inState('held')).toEqual(held);

      // One role again, and still owed the same.
      for (const name of names) app.pays(name, which === 'make' ? 'sloop' : undefined);
      await app.look(1);
      await app.look(16);
      expect(inState('held')).toEqual(held);
      expect(isAsked()).toBe(true);
      expect(done()).toBe(2);
    });

    it('are passed over when all is back: one line each, and no question', async () => {
      await hold();
      for (const name of crew(101, 4)) undo(name);
      await app.look(1);
      await app.look(16);
      for (const name of names) {
        expect(app.ended(name)).toEqual([`${which} done changed`]);
        expect(app.askedAbout(name)).toEqual([]);
      }
      expect(done()).toBe(0);
    });
  });
});

describe('held people whose loss changes', () => {
  const NINE = crew(101, 9).map((name) => name.replace('crew', 'reed'));
  const NAMES = NINE.slice(0, 4);
  const lossAsked = () =>
    app
      .questions()
      .flatMap(({ code, about, facts }) =>
        code === 'lost_plan' && about.kind === 'people' ? [{ people: about.people, facts }] : [],
      );
  /** People who pay for two accounts each and have them. */
  const pairs = async (names: readonly string[]) => {
    app = await startAutomation();
    for (const name of names) {
      app.join(name, [...PAID, 'brigantine'], 'jellyfin');
      app.world.jellyfin.state.add({ name: `${name}_2` });
    }
    await app.look();
    for (const name of names) {
      app.work.link('jellyfin', name, name);
      app.work.link('jellyfin', `${name}_2`, name, 2);
    }
    await app.look(1);
    app.switchOn('turn_off');
  };
  /** All of them are held because their plan became this. */
  const hold = async (plan?: PlanRole, names: readonly string[] = NAMES) => {
    await pairs(names);
    for (const name of names) app.pays(name, plan);
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toHaveLength(names.length);
    expect(lossAsked()).toHaveLength(1);
  };
  const nobodyOff = (names: readonly string[] = NAMES) => {
    expect(app.switched()).toEqual([]);
    for (const name of names) {
      expect(app.isOff('jellyfin', name)).toBe(false);
      expect(app.isOff('jellyfin', `${name}_2`)).toBe(false);
    }
  };

  it.each([
    [3, 0],
    [1, 0],
    [1, 3 * 24 * 60],
  ])('stay held when it grows: %i left, %i minutes later', async (count, minutes) => {
    await hold('sloop');
    const left = NAMES.slice(0, count);
    for (const name of NAMES.slice(count)) app.pays(name, 'brigantine');
    await app.look(1);
    expect(inState('held')).toHaveLength(count);

    for (const name of left) app.pays(name);
    // The bigger loss is seen, and not confirmed yet. The question stays.
    await app.look(1 + minutes);
    expect(inState('held')).toHaveLength(count);
    expect(lossAsked()).toMatchObject([{ people: left.map((name) => app.person(name).id) }]);
    // Confirmed: the older work is replaced, held as well.
    await app.look(16);
    await app.look(60);
    expect(inState('held')).toHaveLength(count);
    expect(lossAsked()).toMatchObject([{ people: left.map((name) => app.person(name).id) }]);
    for (const name of left) {
      expect(app.ended(name)).toEqual(['turn_off done changed']);
      const work = app.workOf(name).find(({ state }) => state === 'held')!;
      expect(work.occasion).toBe(app.person(name).qualifies_changed_at);
      expect(work.facts.asked).toMatchObject({ accounts: { length: 2 } });
    }
    nobodyOff();
  });

  it('stay held through one reading with two roles, however slowly the plans end then', async () => {
    await hold('sloop', NINE);
    for (const name of NINE) app.has(name, ...PAID, 'brigantine', 'sloop');
    await app.look(1);
    for (const name of NINE) app.pays(name, 'sloop');
    for (let day = 0; day < 3; day++) {
      for (const name of NINE.slice(day * 3, day * 3 + 3)) app.pays(name);
      await app.look(1);
      await app.look(16);
      await app.look(24 * 60);
    }
    nobodyOff(NINE);
    expect(inState('held')).toHaveLength(9);
    expect(lossAsked()).toMatchObject([{ people: { length: 9 } }]);
  });

  it('keep what the owner left on, also when an older and smaller loss comes back into view', async () => {
    await pairs(NAMES);
    app.pays('reed101', 'sloop');
    await app.look(1);
    // Before that is confirmed all of it is lost, because a required role is gone.
    app.has('reed101', 'tos', 'sloop');
    for (const name of NAMES.slice(1)) app.pays(name);
    await app.look(5);
    await app.look(16);
    expect(inState('held')).toHaveLength(4);
    leaveAll(NAMES);
    app.pays('reed101', 'sloop');
    for (const minutes of [1, 16, 60]) {
      await app.look(minutes);
      expect(app.questions()).toContainEqual(
        expect.objectContaining({
          code: 'lost_plan',
          about: { kind: 'person', person_id: app.person('reed101').id },
          facts: expect.objectContaining({
            why: 'late',
            accounts: [expect.objectContaining({ name: 'reed101_2' })],
          }),
        }),
      );
    }
    nobodyOff();
    expect(inState('held')).toEqual([]);
  });

  describe('and the owner\'s "leave it" was about a bigger loss', () => {
    /** `reed101` pays for two and loses a required role. */
    const loseRole = () => app.has('reed101', 'tos', 'brigantine');
    /** Their plan is one for one now, which the missing role hides. */
    const shrink = () => app.has('reed101', 'tos', 'sloop');
    const roleIsBack = () => app.pays('reed101', 'sloop');
    /** The second account stays on, however long it takes, and the owner is asked about it. */
    const askedAndOn = async () => {
      // Not asked yet where the decrease is not confirmed.
      await app.look(1);
      for (const minutes of [16, 60]) {
        await app.look(minutes);
        expect(app.questions()).toContainEqual(
          expect.objectContaining({
            code: 'lost_plan',
            about: { kind: 'person', person_id: app.person('reed101').id },
            facts: expect.objectContaining({
              why: 'late',
              accounts: [expect.objectContaining({ name: 'reed101_2' })],
            }),
          }),
        );
      }
      nobodyOff();
    };

    it.each([
      ['five minutes after it', 5, 16],
      ['three days after it, shortly before the answer', 3 * 24 * 60, 2],
    ])('leaves on what a decrease names that was seen %s', async (_name, later, answered) => {
      await pairs(NAMES);
      loseRole();
      for (const name of NAMES.slice(1)) app.pays(name);
      await app.look(1);
      await app.look(16);
      shrink();
      await app.look(later);
      const { qualifies_changed_at, plan_changed_at } = app.person('reed101');
      expect(plan_changed_at! > qualifies_changed_at!).toBe(true);
      await app.look(answered);
      expect(inState('held')).toHaveLength(4);
      leaveAll(NAMES);
      roleIsBack();
      await askedAndOn();
      expect(inState('held')).toEqual([]);
    });

    it('leaves it on where no automatic work was ever written', async () => {
      await pairs(NAMES);
      app.switchOff('turn_off');
      loseRole();
      await app.look(1);
      await app.look(1);
      app.switchOn('turn_off');
      shrink();
      await app.look(5);
      await app.look(16);
      expect(app.askedAbout('reed101')).toEqual(['lost_plan']);
      leaveAll(['reed101']);
      expect(app.askedAbout('reed101')).toEqual([]);
      roleIsBack();
      await askedAndOn();
      expect(app.automatic()).toEqual([]);
    });

    it('acts on a decrease that was seen after the answer', async () => {
      await pairs(NAMES);
      app.switchOff('turn_off');
      loseRole();
      await app.look(1);
      await app.look(1);
      app.switchOn('turn_off');
      await app.look(16);
      leaveAll(['reed101']);
      roleIsBack();
      await app.look(1);
      nobodyOff();
      expect(app.askedAbout('reed101')).toEqual([]);
      await app.look(16);
      expect(app.isOff('jellyfin', 'reed101')).toBe(false);
      expect(app.isOff('jellyfin', 'reed101_2')).toBe(true);
      expect(app.switched()).toHaveLength(1);
    });

    it('changes nothing for somebody else', async () => {
      await pairs(NAMES);
      app.switchOff('turn_off');
      app.pays('reed102');
      await app.look(1);
      app.switchOn('turn_off');
      app.pays('reed101', 'sloop');
      await app.look(1);
      await app.look(14);
      leaveAll(['reed102']);
      await app.look(2);
      expect(app.isOff('jellyfin', 'reed101_2')).toBe(true);
      expect(app.switched()).toHaveLength(1);
    });

    it('holds back no accounts that switch 1 makes, also for a change seen before it', async () => {
      app = await startAutomation();
      app.switchOn('make');
      app.join('late_reed', PAID);
      for (const name of ['kelp', 'kelp_2']) app.world.jellyfin.state.add({ name });
      await app.look(1);
      app.work.link('jellyfin', 'kelp', 'late_reed');
      app.work.link('jellyfin', 'kelp_2', 'late_reed', 2);
      // Nothing is made for this change, because they have accounts.
      app.pays('late_reed', 'brigantine');
      await app.look(1);
      app.pays('late_reed', 'sloop');
      await app.look(1);
      await app.look(16);
      expect(app.askedAbout('late_reed')).toEqual(['lost_plan']);
      leaveAll(['late_reed']);
      const { qualifies_changed_at } = app.person('late_reed');
      expect(app.records.view().answers).toEqual([
        expect.objectContaining({ person_id: app.person('late_reed').id, question: 'lost_plan' }),
      ]);
      expect(app.records.view().answers[0]!.at > qualifies_changed_at!).toBe(true);
      // The owner finds that neither account is theirs. So they pay and have none.
      for (const name of ['kelp', 'kelp_2']) {
        const about = { person_id: app.person('late_reed').id, seen: app.seen('late_reed') };
        const answer = app.links.notTheirs({ ...about, account: app.row('jellyfin', name).id });
        expect(answer.ok).toBe(true);
      }
      app.work.link('jellyfin', 'kelp', 'aunt_rosalind', 3);
      app.work.link('jellyfin', 'kelp_2', 'juniper', 3);
      expect(app.made()).toEqual([]);
      await app.look(1);
      expect(app.person('late_reed').qualifies_changed_at).toBe(qualifies_changed_at);
      expect(app.automatic()).toEqual(['make late_reed done']);
      expect(app.made()).toEqual(['late_reed']);
    });
  });

  it('stay held when a smaller plan comes back', async () => {
    await hold();
    for (const name of NAMES.slice(1)) app.pays(name, 'brigantine');
    app.pays('reed101', 'sloop');
    for (const minutes of [1, 16, 60]) {
      await app.look(minutes);
      expect(inState('held')).toEqual(['turn_off reed101 held']);
      expect(lossAsked()).toHaveLength(1);
    }
    const [work] = app.workOf('reed101').filter(({ state }) => state === 'held');
    expect(work!.occasion).toBe(app.person('reed101').plan_changed_at);
    expect(work!.facts.asked).toMatchObject({
      accounts: [app.row('jellyfin', 'reed101_2').id],
    });
    nobodyOff();
  });

  it('are left alone when the owner says so before the bigger loss is confirmed', async () => {
    await hold('sloop');
    for (const name of NAMES) app.pays(name);
    await app.look(1);
    leaveAll(NAMES);
    for (const minutes of [1, 16, 60, 26 * 60]) await app.look(minutes);
    nobodyOff();
    expect(inState('held')).toEqual([]);
    expect(lossAsked()).toEqual([]);
  });

  it('are passed over when all of it is back: one line each, and no question', async () => {
    await hold('sloop');
    for (const name of NAMES) app.pays(name);
    await app.look(1);
    for (const name of NAMES) app.pays(name, 'brigantine');
    for (const minutes of [1, 16, 60]) await app.look(minutes);
    for (const name of NAMES) {
      expect(app.ended(name)).toEqual(['turn_off done changed']);
      expect(app.askedAbout(name)).toEqual([]);
    }
    nobodyOff();
  });
});

describe('held people', () => {
  it('are left alone again when their plan is the one at which the owner left them', async () => {
    app = await startAutomation();
    // Left without accounts at a plan of two.
    leaveAll(['pepper_moth'], 'accounts_owed');
    app.switchOn('make');
    app.pays('pepper_moth');
    await app.look(1);
    app.pays('pepper_moth', 'galleon');
    SWITCHES.make.begin(crew(101, 3));
    await app.look(1);
    expect(inState('held')).toHaveLength(4);
    app.pays('pepper_moth', 'brigantine');
    for (const name of crew(101, 3)) SWITCHES.make.undo(name);
    await app.look(1);
    expect(app.ended('pepper_moth')).toEqual(['make done left_alone']);
    // Nobody waits behind it.
    SWITCHES.make.begin(crew(104, 1));
    await app.look(1);
    expect(app.made()).toEqual(['reed104']);
    expect(app.askedAbout('pepper_moth')).toEqual([]);
  });

  it('whose accounts are to be made stay held while an account has no answer', async () => {
    app = await startAutomation();
    app.switchOn('make');
    SWITCHES.make.begin(crew(101, 4));
    await app.look(1);
    app.world.emby.state.add({ name: 'unknown_to_all' });
    await app.look(1);
    expect(inState('held')).toHaveLength(4);
    app.answerAll();
    await app.look(1);
    expect(inState('held')).toHaveLength(4);
    expect(app.made()).toEqual([]);
  });

  it('who cannot be judged stay held', async () => {
    app = await startAutomation({ crew: 4 });
    app.switchOn('turn_off');
    const { log, run } = failing(unreadable('crew101'));
    SWITCHES.turn_off.begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    await run();
    expect(log).toEqual(['unexpected automation/turn_off TypeError']);
    expect(inState('held')).toHaveLength(4);
    expect(app.ended('crew101')).toEqual([]);
  });

  it('do not have somebody among them whose other work is under way, who is acted on alone', async () => {
    await busyWhileHeld();
    await app.look(5);
    await app.look(5);
    // Within the day, and by now nobody is held.
    expect(app.switched().sort()).toEqual([
      'emby fenwick off',
      'emby fenwick_2 off',
      'jellyfin fenwick off',
    ]);
    expect(inState('held')).toEqual([]);
  });

  it('do not have somebody among them whose other work is under way, who is asked about after a day', async () => {
    await busyWhileHeld();
    await app.look(25 * 60);
    await app.look(5);
    expect(app.switched()).toEqual([]);
    expect(app.askedAbout('fenwick')).toContain('lost_plan');
  });

  /** Three are held and answered for. The fourth has work of the owner's that waits for Emby. */
  async function busyWhileHeld() {
    app = await startAutomation({ crew: 3 });
    app.live('emby', 'fenwick_3').policy.IsDisabled = true;
    await app.look();
    app.switchOn('turn_off');
    await app.world.emby.stop();
    app.work.create({
      person_id: app.person('fenwick').id,
      kind: 'turn_on',
      asked: { accounts: [app.row('emby', 'fenwick_3').id] },
      by: 'owner',
      request_id: 'turn-on-the-third',
    });
    await app.work.settle();
    SWITCHES.turn_off.begin([...crew(101, 3), 'fenwick']);
    await app.look(1, ['emby']);
    await app.look(16, ['emby']);
    expect(inState('held')).toHaveLength(3);
    expect(app.askedAbout('fenwick')).not.toContain('lost_plan');
    leaveAll(crew(101, 3));
    await app.world.emby.start();
  }

  it('begin a new count when the owner has answered for all of them', async () => {
    app = await startAutomation({ crew: 13 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 10));
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toHaveLength(10);
    leaveAll(crew(101, 10));
    SWITCHES.turn_off.begin(crew(111, 3));
    await app.look(1);
    await app.look(15);
    expect(app.switched().sort()).toEqual(crew(111, 3).map((name) => `jellyfin ${name} off`));
  });
});

describe('the count of a day', () => {
  it('leaves out whom the owner answered for himself', async () => {
    app = await startAutomation({ crew: 5 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    await turnOffAll(crew(101, 4));
    SWITCHES.turn_off.begin(crew(105, 1));
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toEqual([]);
    expect(app.switched()).toHaveLength(5);
  });

  it('takes in what was sent today for older work, after "Try again"', async () => {
    app = await startAutomation({ crew: 4 });
    app.switchOn('turn_off');
    app.world.inject({
      service: 'jellyfin',
      call: 'set_policy',
      fault: { kind: 'status', status: 403 },
      times: 3,
    });
    SWITCHES.turn_off.begin(crew(101, 3));
    await app.look(1);
    await app.look(16);
    expect(inState('stopped')).toHaveLength(3);
    await app.look(30 * 60);
    for (const { id, state } of app.records.view().work)
      if (state === 'stopped') expect(app.work.engine.again(id, null).ok).toBe(true);
    await app.work.settle();
    SWITCHES.turn_off.begin(crew(104, 1));
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toEqual(['turn_off crew104 held']);
  });

  it('leaves out who did not qualify at a new baseline, also when their plan role changes', async () => {
    app = await startAutomation({ crew: 4 });
    app.has('crew104', 'sloop');
    await app.requires('verified');
    await app.look(1);
    expect(app.askedAbout('crew104')).toEqual(['lost_plan']);
    app.switchOn('turn_off');
    app.has('crew104', 'brigantine');
    SWITCHES.turn_off.begin(crew(101, 3));
    await app.look(1);
    expect(app.person('crew104')).toMatchObject({ qualifies_changed_at: null });
    expect(app.person('crew104').plan_changed_at).not.toBeNull();
    await app.look(16);
    expect(inState('held')).toEqual([]);
    expect(app.switched()).toHaveLength(3);
    expect(app.isOff('jellyfin', 'crew104')).toBe(false);
  });
});

describe('an answer for held people', () => {
  it('leaves out whoever changed since the question', async () => {
    app = await startAutomation({ crew: 4 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 4));
    await app.look(1);
    await app.look(16);
    const seen = app.seen('crew101');
    app.pays('crew101', 'sloop');
    await app.look(1);
    const person_id = app.person('crew101').id;
    const answer = app.links.leave({ person_id, seen, question: 'lost_plan', work_id: null });
    expect(answer).toMatchObject({ ok: false, refusal: { code: 'changed' } });
    expect(app.ended('crew101')).toEqual(['turn_off done changed']);
  });
});

describe('the two switches', () => {
  it('count by themselves', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn('make');
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 4));
    SWITCHES.make.begin(crew(101, 3));
    await app.look(1);
    await app.look(16);
    expect(app.made()).toHaveLength(3);
    expect(off()).toBe(0);
    expect(inState('held')).toHaveLength(4);
  });
});

describe('losses', () => {
  it('holds three more while ten are held', async () => {
    app = await startAutomation({ crew: 13 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 10));
    await app.look(1);
    await app.look(16);
    SWITCHES.turn_off.begin(crew(111, 3));
    await app.look(5);
    await app.look(16);
    expect(inState('held')).toHaveLength(13);
    expect(off()).toBe(0);
  });

  it('holds three when twenty more follow five minutes later', async () => {
    app = await startAutomation({ crew: 23 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 3));
    await app.look(1);
    SWITCHES.turn_off.begin(crew(104, 20));
    await app.look(5);
    // Only the first three are confirmed now.
    await app.look(11);
    expect(inState('held')).toHaveLength(3);
    await app.look(5);
    expect(inState('held')).toHaveLength(23);
    expect(off()).toBe(0);
  });

  it('counts a smaller plan like a lost one', async () => {
    app = await startAutomation({ crew: 3 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 3));
    app.pays('fenwick', 'sloop');
    await app.look(1);
    await app.look(16);
    expect(inState('held')).toHaveLength(4);
    expect(off()).toBe(0);
  });

  it('does not count somebody with nothing on', async () => {
    app = await startAutomation({ crew: 3 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 3));
    app.pays('pepper_moth'); // No account at all.
    app.pays('driftwood'); // Off everywhere.
    await app.look(1);
    await app.look(16);
    expect(off()).toBe(3);
    expect(inState('held')).toEqual([]);
    // Nothing is written about somebody who has no account to lose.
    expect(app.workOf('pepper_moth')).toEqual([]);
    expect(app.ended('driftwood')).toEqual(['turn_off done changed']);
  });

  it('passes over held work when no account is left to turn off', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn('turn_off');
    SWITCHES.turn_off.begin(crew(101, 3));
    app.pays('fenwick', 'sloop');
    await app.look(1);
    await app.look(16);
    // Not theirs; turned off elsewhere; and a number that covers all of them.
    const answer = app.links.notTheirs({
      person_id: app.person('crew101').id,
      account: app.row('jellyfin', 'crew101').id,
      seen: app.seen('crew101'),
    });
    expect(answer.ok).toBe(true);
    app.live('jellyfin', 'crew102').policy.IsDisabled = true;
    await app.numbers({ sloop: 3 });
    await app.look(1);
    for (const name of ['crew101', 'crew102', 'fenwick'])
      expect(app.ended(name)).toEqual(['turn_off done changed']);
    expect(inState('held')).toEqual(['turn_off crew103 held']);
    expect(off()).toBe(0);
  });

  const confirm = async () => {
    await app.read();
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
  };

  it('are decided for the others when one person cannot be judged, who counts', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn('turn_off');
    const { log, run } = failing(unreadable('bramble'));
    SWITCHES.turn_off.begin(crew(101, 2));
    await confirm();
    await run();
    await app.work.engine.idle();
    expect(off()).toBe(2);
    SWITCHES.turn_off.begin(crew(103, 1));
    await confirm();
    await run();
    await app.work.engine.idle();
    // With the two of today and the one who is not known it is four.
    expect(inState('held')).toEqual(['turn_off crew103 held']);
    expect(log).toEqual([
      'unexpected automation/turn_off TypeError',
      'unexpected automation/turn_off TypeError',
    ]);
  });

  it('are written for the others when one cannot be saved, who follows later', async () => {
    app = await startAutomation({ crew: 6 });
    app.switchOn('turn_off');
    const { log, run } = failing(({ people }) => people, 1);
    SWITCHES.turn_off.begin(crew(101, 3));
    await confirm();
    await run();
    await app.work.engine.idle();
    expect(app.switched()).toEqual(['jellyfin crew102 off', 'jellyfin crew103 off']);
    expect(log).toEqual(['unexpected automation/turn_off Error']);
    await run();
    await app.work.engine.idle();
    expect(app.switched()).toHaveLength(3);
  });
});
