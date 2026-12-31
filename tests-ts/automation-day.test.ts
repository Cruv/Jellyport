/**
 * A change is acted on by itself only within a day of being seen, and otherwise asked about (7, "3.1
 * and 3.2 reviews"). And whose make it is, when the owner had a hand in it. With the real records,
 * readings, settings, questions and engine, against the pretend servers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAID, startAutomation, type AutomationWorld } from './fixtures/automation.js';

vi.setConfig({ testTimeout: 60_000 });

let app: AutomationWorld;
afterEach(() => app.close());

const DAY = 24 * 60;
/** The question about a lost plan of this person, alone or with others. */
const lostPlan = (name: string) => {
  const { id } = app.person(name);
  return app.questions().find(({ code, about }) => {
    const isAbout =
      about.kind === 'person'
        ? about.person_id === id
        : 'people' in about && about.people.includes(id);
    return code === 'lost_plan' && isAbout;
  });
};
const askedLate = (...accounts: string[]) => ({
  facts: { why: 'late', accounts: accounts.map((name) => ({ name })) },
  answers: expect.arrayContaining(['turn_off', 'leave']),
});

describe('a loss of a month ago', () => {
  it('turns off no account that is linked now, and is asked about', async () => {
    app = await startAutomation();
    app.switchOn('turn_off');
    app.pays('pepper_moth');
    await app.look(1);
    await app.look(16);
    app.world.jellyfin.state.add({ name: 'second_moth' });
    await app.look(30 * DAY);
    app.work.link('jellyfin', 'second_moth', 'pepper_moth');
    expect(lostPlan('pepper_moth')).toMatchObject(askedLate('second_moth'));
    await app.look(1);
    await app.look(16);
    expect(app.switched()).toEqual([]);
    expect(app.automatic()).toEqual([]);
    expect(lostPlan('pepper_moth')).toMatchObject(askedLate('second_moth'));
  });

  it('turns off no account that was an administrator’s, and is asked about', async () => {
    app = await startAutomation({ crew: 1 });
    app.switchOn('turn_off');
    app.live('jellyfin', 'crew101').policy.IsAdministrator = true;
    app.pays('crew101');
    await app.look(1);
    await app.look(16);
    expect(lostPlan('crew101')).toBeUndefined();
    app.live('jellyfin', 'crew101').policy.IsAdministrator = false;
    await app.look(30 * DAY);
    await app.look(16);
    expect(app.switched()).toEqual([]);
    expect(app.automatic()).toEqual([]);
    expect(lostPlan('crew101')).toMatchObject(askedLate('crew101'));
  });
});

describe('a loss that is confirmed', () => {
  it('25 hours after it was seen is asked about', async () => {
    app = await startAutomation({ crew: 1 });
    app.switchOn('turn_off');
    app.pays('crew101');
    await app.look(1);
    await app.look(25 * 60);
    await app.look(16);
    expect(app.switched()).toEqual([]);
    expect(app.automatic()).toEqual([]);
    expect(lostPlan('crew101')).toMatchObject(askedLate('crew101'));
  });

  it('within the day is acted on', async () => {
    app = await startAutomation({ crew: 1 });
    app.switchOn('turn_off');
    app.pays('crew101');
    await app.look(1);
    await app.look(23 * 60);
    expect(app.switched()).toEqual(['jellyfin crew101 off']);
    expect(lostPlan('crew101')).toBeUndefined();
  });

  it.each([-30, -10, -1, 0, 1, 10, 30])(
    'has automation or the question, never both and never neither: a day and %i minutes',
    async (minutes) => {
      app = await startAutomation({ crew: 1 });
      app.switchOn('turn_off');
      app.pays('crew101');
      await app.look(1);
      vi.setSystemTime(
        Date.parse(app.person('crew101').qualifies_changed_at!) + (DAY + minutes) * 60_000,
      );
      await app.read();
      const isAsked = lostPlan('crew101') !== undefined;
      await app.automation();
      expect(app.automatic().length > 0).toBe(!isAsked);
      expect(isAsked).toBe(minutes >= 0);
      await app.work.settle();
      expect(app.switched()).toHaveLength(isAsked ? 0 : 1);
    },
  );
});

describe('a switch whose start time cannot be read', () => {
  it.each(['', '0', 'garbage'])(
    'acts on nobody, and the owner is asked: "%s"',
    async (on_since) => {
      app = await startAutomation({ crew: 1 });
      app.switchOn('make');
      app.switchOn('turn_off');
      const broken = { on_since, ever_on: true } as const;
      app.records.change((change) =>
        change.saveSetting('switches', { make: broken, turn_off: broken }),
      );
      app.pays('crew101');
      app.join('late_reed', [...PAID, 'sloop']);
      await app.look(1);
      await app.look(16);
      expect(app.automatic()).toEqual([]);
      expect(app.switched()).toEqual([]);
      expect(app.made()).toEqual([]);
      expect(lostPlan('crew101')).toMatchObject(askedLate('crew101'));
      expect(app.askedAbout('late_reed')).toContain('accounts_owed');
    },
  );
});

describe('while Discord is not there', () => {
  it.each([
    ['is switched off', { on: false }],
    ['has no server', { server_id: null }],
  ] as const)('nothing is decided from its last good reading: it %s', async (_, change) => {
    app = await startAutomation({ crew: 1 });
    app.switchOn('make');
    app.switchOn('turn_off');
    app.pays('crew101');
    await app.look(1);
    app.join('late_reed', [...PAID, 'sloop']);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await app.read();
    app.records.change((records) =>
      records.saveSetting('discord', { ...records.setting('discord'), ...change }),
    );
    await app.automation();
    expect(app.automatic()).toEqual([]);
  });
});

describe('the owner’s own make', () => {
  /** Not paying for a moment, and then paying again: a change that begins now. */
  const paysAnew = async () => {
    app.pays('late_reed');
    await app.look(1);
    app.switchOn('make');
    app.pays('late_reed', 'sloop');
    await app.look(1);
  };

  it('since the change makes it his, although its account is somebody else’s now', async () => {
    app = await startAutomation();
    app.switchOn('make');
    app.join('late_reed', [...PAID, 'sloop']);
    vi.setSystemTime(Date.now() + 60_000);
    await app.read();
    app.work.make('late_reed', { slot: 1, typed_name: 'chosen_reed' });
    await app.work.settle();
    app.records.change((change) => change.unlinkAccount(app.row('jellyfin', 'chosen_reed').id));
    app.answerAllAs('aunt_rosalind');
    await app.look(1);
    expect(app.automatic()).toEqual(['make late_reed done changed']);
    expect(app.made()).toEqual(['chosen_reed']);
  });

  it('before the change does not count', async () => {
    app = await startAutomation();
    app.join('late_reed', [...PAID, 'sloop']);
    await app.look(1);
    app.work.make('late_reed', { slot: 1, typed_name: 'chosen_reed' });
    await app.work.settle();
    app.records.change((change) => change.unlinkAccount(app.row('jellyfin', 'chosen_reed').id));
    app.answerAllAs('aunt_rosalind');
    await paysAnew();
    expect(app.automatic()).toEqual(['make late_reed done']);
    expect(app.made()).toEqual(['chosen_reed', 'late_reed']);
  });

  it('before the change makes it his while it is still asked about', async () => {
    app = await startAutomation();
    app.join('late_reed', [...PAID, 'sloop']);
    await app.look(1);
    // An account with that name appears in the same moment, so nobody knows whose it is.
    app.world.inject({
      service: 'jellyfin',
      call: 'make_account',
      fault: {
        kind: 'meanwhile',
        when: 'before',
        do: () => void app.world.jellyfin.state.add({ name: 'chosen_reed' }),
      },
    });
    const own = app.work.make('late_reed', { slot: 1, typed_name: 'chosen_reed' });
    await app.work.settle();
    expect(app.work.work(own).code).toBe('name_appeared');
    await app.look(1);
    app.answerAllAs('aunt_rosalind');
    await paysAnew();
    expect(app.askedAbout('late_reed')).toEqual(['work_stopped']);
    expect(app.automatic()).toEqual(['make late_reed done changed']);
    expect(app.made()).toEqual([]);
  });
});
