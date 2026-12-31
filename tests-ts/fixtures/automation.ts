/**
 * The world in which automation is tested: `startWork` with everything real that automation meets,
 * that is the readings, the matching, the settings, the owner's answers, and the engine with its
 * plans for making, turning on and turning off. For the tests of task 3.1.
 *
 *   const app = await startAutomation();   // read once, every account has an answer
 *   app.switchOn('turn_off');
 *   app.pays('juniper');                   // no plan role any more
 *   await app.look();                      // the readings, then automation, then the engine
 *   await app.look(16);                    // the same, 16 minutes later
 *   await app.close();                     // fails if anything was written twice
 *
 * The clock is moved by `look` for the whole process, so everything agrees about the time.
 */
import { vi } from 'vitest';
import { createAutomation, type AutomationOptions } from '../../server/automation.js';
import type { Discord, RunAutomation, SettingValues, Work } from '../../server/contracts.js';
import type {
  DiscordId,
  MediaServer,
  Need,
  Service,
  Slot,
  Switch,
} from '../../server/http/answers.js';
import type { PretendRole } from '../../server/demo.js';
import { createLinks, type Links } from '../../server/people/links.js';
import { matches, unansweredAccounts } from '../../server/people/matches.js';
import { leftFor, listed, questions, worldOf } from '../../server/people/questions.js';
import { seenOfPerson, seenOfSetting } from '../../server/people/seen.js';
import { createReadings, type Readings } from '../../server/readings.js';
import { createRoleNames } from '../../server/role-names.js';
import { SettingsService } from '../../server/settings-service.js';
import { accessRules } from '../../server/work/access.js';
import { makeRules } from '../../server/work/make.js';
import { backups, CURRENT } from './people-input.js';
import { MINUTE, startWork, type WorkWorld } from './work.js';

/** What everybody needs besides the role of a plan. */
export const PAID: readonly PretendRole[] = ['verified', 'tos'];
export type PlanRole = 'sloop' | 'brigantine' | 'galleon';

export interface AutomationWorldOptions {
  /** So many more members with a Sloop plan and a Jellyfin account: `crew101`, `crew102`. */
  readonly crew?: number;
  readonly automation?: Partial<AutomationOptions>;
}

export async function startAutomation({ crew = 0, automation = {} }: AutomationWorldOptions = {}) {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
  let work: WorkWorld | null = null;
  let parts: {
    readonly readings: Readings;
    readonly automation: RunAutomation;
    readonly links: Links;
    readonly discord: Discord;
    readonly settings: SettingsService;
  };
  let observe_only = false;
  const log: string[] = [];

  work = await startWork({
    more: ({ records, gate, discord }) => {
      const now = () => new Date().toISOString();
      const unanswered = () => unansweredAccounts(matches(records.view(), now()));
      const readings = createReadings({
        records,
        gate,
        discord,
        role_names: createRoleNames(),
        on_read: () => parts.automation(),
      });
      const make = makeRules({ gate, discord, read: readings.run, unanswered });
      const access = accessRules({ gate, discord, read: readings.run });
      parts = {
        readings,
        discord,
        automation: createAutomation({
          records,
          observe_only,
          run_work: () => work!.engine.run(),
          unanswered,
          log: (line) => log.push(line),
          ...automation,
        }),
        links: createLinks({
          records,
          now,
          observe_only,
          leftHolds: (view, about) =>
            leftFor([view, matches(view, now()), CURRENT, backups(), now()], about),
          listed: (view) => {
            const input = [view, matches(view, now()), CURRENT, backups(), now()] as const;
            return listed(worldOf(...input), questions(...input));
          },
        }),
        settings: new SettingsService({
          records,
          gate,
          auth_client: work?.world.authClient as never,
          discord,
          run_reading: readings.run,
          unanswered,
          backup_status: async () => backups(),
          role_name: () => null,
          demo: false,
        }),
      };
      return {
        plans: { ...access.plans, make: make.plan },
        rules: {
          ...access.rules,
          make_account: make.make_account,
          apply_template: make.apply_template,
        },
      };
    },
  });
  const { world } = work;

  /** Reads all three. A test says which of them cannot be read. */
  const read = async (failing: readonly Service[] = []): Promise<void> => {
    for (const service of ['jellyfin', 'emby', 'discord'] as const) {
      const { ok } = await parts.readings.run(service);
      if (ok === failing.includes(service))
        throw new Error(`Reading ${service} ${ok ? 'did not fail' : 'failed'}.`);
    }
  };

  const savePlans = async (plans: SettingValues['plans']): Promise<void> => {
    const seen = seenOfSetting('plans', work.records.setting('plans'));
    const saved = await parts.settings.savePlans({ seen, ...plans }, async () => ({
      ok: true,
      value: undefined,
    }));
    if (!saved.ok) throw new Error(`The plans were refused: ${saved.refusal.code}`);
  };

  const app = {
    work,
    world,
    log,
    read,
    get automation() {
      return parts.automation;
    },
    get readings() {
      return parts.readings;
    },
    get links() {
      return parts.links;
    },
    get settings() {
      return parts.settings;
    },
    get records() {
      return work.records;
    },

    // --- the world -----------------------------------------------------------------------------

    /** Somebody new in the Discord server, with an account on each server if they are named. */
    join(name: string, roles: readonly PretendRole[] = [], ...accounts: MediaServer[]): void {
      const ids = roles.map((role) => world.discord.roles[role]);
      world.discord.gateway.join(name, ids, { joined_at: '2020-01-01T00:00:00Z' });
      for (const server of accounts) world[server].state.add({ name });
    },
    /** The roles that Discord has now. The records learn it only from a reading. */
    has(name: string, ...roles: PretendRole[]): void {
      const id = world.discord.id(name);
      world.discord.gateway.members.get(id)!.roles = roles.map((role) => world.discord.roles[role]);
    },
    /** They pay for this plan now, or for none. */
    pays: (name: string, plan?: PlanRole): void => app.has(name, ...PAID, ...(plan ? [plan] : [])),
    live: (server: MediaServer, name: string) => world[server].state.get(name),
    isOff: (server: MediaServer, name: string) => app.live(server, name).policy.IsDisabled === true,
    /** Every request that turned an account on or off, in order. */
    switched: (): string[] =>
      world.writes
        .filter(({ call }) => call === 'set_policy')
        .map(({ service, target, body }) => {
          const { name } = world[service as MediaServer].state.get(target!);
          return { service, name, off: (body as { IsDisabled?: boolean }).IsDisabled === true };
        })
        // The template of a new account is written with the same request.
        .filter(({ name, off }) => off || !app.made().includes(name))
        .map(({ service, name, off }) => `${service} ${name} ${off ? 'off' : 'on'}`),
    /** The names of the accounts that were made, in order. */
    made: (): string[] =>
      world.writes
        .filter(({ call, applied }) => call === 'make_account' && applied)
        .map(({ target }) => target!),

    // --- the owner -----------------------------------------------------------------------------

    switchOn(which: Switch): void {
      const seen = seenOfSetting('switches', app.records.setting('switches'));
      const saved = parts.settings.setSwitch({ seen, switch: which, on: true });
      if (!saved.ok) throw new Error(`The switch was refused: ${saved.refusal.code}`);
    },
    switchOff(which: Switch): void {
      const seen = seenOfSetting('switches', app.records.setting('switches'));
      parts.settings.setSwitch({ seen, switch: which, on: false });
    },
    /** A plan's number, as Setup saves it. */
    async numbers(slots: Partial<Record<PlanRole, Slot>>): Promise<void> {
      const { required_role_ids, plans } = app.records.setting('plans');
      await savePlans({
        required_role_ids,
        plans: plans.map((plan) => ({
          ...plan,
          slots: slots[plan.id as PlanRole] ?? plan.slots,
        })),
      });
    },
    /** Only this role is required besides a plan, which asks for a new baseline. */
    requires: (role: PretendRole): Promise<void> =>
      savePlans({
        ...app.records.setting('plans'),
        required_role_ids: [world.discord.roles[role] as DiscordId],
      }),
    person: (name: string) => work.person(name),
    seen: (name: string) => seenOfPerson(app.records.view(), work.person(name)),
    row(server: MediaServer, name: string) {
      const found = app.records
        .view()
        .accounts.find((each) => each.server === server && each.name === name);
      if (!found) throw new Error('No such account.');
      return found;
    },
    /** Every account that is still unanswered gets its person, or one who is not in Discord. */
    answerAll(): void {
      const view = app.records.view();
      const { same_name, guesses, fits_several, rest } = matches(view, new Date().toISOString());
      const open = [...same_name, ...guesses, ...fits_several].map(({ account }) => account);
      app.records.change((change) => {
        for (const { id, name, server } of [...open, ...rest]) {
          const seed = world.people.find((each) => each[server].some((own) => own.name === name));
          const own = seed?.username ?? name;
          const person =
            change.view().people.find((each) => each.name === own)?.id ??
            change.addPerson(own, null).person;
          const slot = (/_([23])$/.exec(name)?.[1] ?? 1) as Slot;
          const place = own === 'fenwick' ? (Number(slot) as Slot) : 1;
          change.linkAccount(id, person, place);
        }
      });
    },

    /** Every account without an answer is this person's, in the slots from 3 down. */
    answerAllAs(name: string): void {
      const { id } = work.person(name);
      const view = app.records.view();
      const { same_name, guesses, fits_several, rest } = matches(view, new Date().toISOString());
      const open = [...same_name, ...guesses, ...fits_several].map(({ account }) => account);
      app.records.change((change) => {
        for (const account of [...open, ...rest]) change.linkAccount(account.id, id, 3);
      });
    },

    // --- what comes of it ----------------------------------------------------------------------

    /** So much later there is a reading, then automation decides and the engine works. */
    async look(minutes = 0, failing: readonly Service[] = []): Promise<void> {
      if (minutes) vi.setSystemTime(Date.now() + minutes * MINUTE);
      await read(failing);
      await parts.automation();
      await work.engine.idle();
      // Its timers do not know that the clock was moved.
      await work.settle();
    },
    /** All automatic work, in order: `make juniper done`, `turn_off bramble held`. */
    automatic: (): string[] =>
      app.records
        .view()
        .work.filter(({ occasion }) => occasion !== null)
        .map(({ kind, person_id, state, code }) =>
          [kind, app.records.person(person_id)!.name, state, code].filter(Boolean).join(' '),
        ),
    workOf: (name: string): readonly Work[] =>
      app.records.view().work.filter(({ person_id }) => person_id === work.person(name).id),
    /** The lines about work of theirs that ended without being done. */
    ended: (name: string): string[] =>
      app.records
        .history({ before: null, person_id: work.person(name).id, find: null, limit: 100 })
        .flatMap((line) => {
          if (line.code !== 'work_ended') return [];
          return [`${line.facts.kind} ${line.facts.state} ${line.facts.code}`];
        })
        .reverse(),
    questions(): readonly Need[] {
      const now = new Date().toISOString();
      const view = app.records.view();
      return questions(view, matches(view, now), CURRENT, backups(), now);
    },
    /** The codes of the questions that are about this person, alone or with others. */
    askedAbout: (name: string): string[] =>
      app.questions().flatMap(({ code, about }) => {
        const { id } = work.person(name);
        const isAbout =
          (about.kind === 'person' && about.person_id === id) ||
          (about.kind === 'people' && about.people.includes(id));
        return isAbout ? [code] : [];
      }),
    /** The app is gone in this moment and starts again. */
    async restart(options: { readonly observe_only?: boolean } = {}): Promise<void> {
      await parts.readings.close();
      await work.kill();
      observe_only = options.observe_only ?? false;
      await work.start(observe_only);
      work.engine.run();
      await work.engine.idle();
    },
    async close(options?: Parameters<WorkWorld['close']>[0]): Promise<void> {
      try {
        await parts.readings.close();
        await work.close(options);
      } finally {
        vi.useRealTimers();
      }
    },
  };

  for (let n = 1; n <= crew; n++) app.join(`crew${100 + n}`, [...PAID, 'sloop'], 'jellyfin');
  // The first complete reading: the baseline. Then nothing is unanswered.
  await read();
  app.answerAll();
  return app;
}
export type AutomationWorld = Awaited<ReturnType<typeof startAutomation>>;
