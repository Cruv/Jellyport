/**
 * The work engine in the test world, with the real records, gate and Discord module. For the tests of
 * `server/work/`.
 *
 *   const work = await startWork();
 *   const id = work.make('pepper_moth', 1, 2);
 *   await work.settle();
 *   ...
 *   await work.close(); // fails if anything was written twice, or a secret can be read
 *
 * Every send goes through a guard: it fails the test if the step is not committed as `sent`, if a
 * transaction is open, or if the same step is sent twice. A test adds the sends of its own action,
 * so this file stays as it is:
 *
 *   startWork({
 *     sends: ['openTransfer'], // more methods of the gate or of the Discord module
 *     more: ({ records, gate, guard }) => rulesOf({ records, gate, transfer: guard(transfer, ['copy']) }),
 *   });
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Account,
  Discord,
  MediaGate,
  NewWork,
  Occasion,
  Records,
  RunReading,
  StepKey,
  Work,
} from '../../server/contracts.js';
import { openRecords } from '../../server/db/index.js';
import { makeDiscord } from '../../server/discord/index.js';
import type {
  AccountId,
  DiscordId,
  Keep,
  MediaServer,
  NewAccount,
  PlanId,
  Secret,
  ServerAccountId,
  ServerId,
  Slot,
  StepAction,
  WorkId,
} from '../../server/http/answers.js';
import { createMediaGate } from '../../server/media-gate.js';
import { MediaWorkload } from '../../server/media-workload.js';
import { whoQualifies } from '../../server/people/facts.js';
import {
  createEngine,
  type AllStepRules,
  type Engine,
  type WorkPlans,
} from '../../server/work/engine.js';
import { loginRules } from '../../server/work/login.js';
import { makeRules } from '../../server/work/make.js';
import { repeatedRoutine, repeatedWrites, startWorld, type WorldCall } from './world.js';

export const MINUTE = 60_000;
export const PUBLIC_URL = 'https://watch.example.test';
type SendName = keyof MediaGate | keyof Discord;
const SENDS: readonly SendName[] = [
  'makeAccount',
  'applyTemplate',
  'switchAccount',
  'sendLogin',
  'sendEmbyOff',
];

/**
 * Another part that sends. The methods named take the `StepRef` first, or a request with a `step`,
 * and are guarded like those of the gate. The rules must use what this returns.
 */
export type Guard = <T extends object>(part: T, sends: readonly (keyof T & string)[]) => T;

type SentStep = StepKey & { readonly action: StepAction };

/** Holds one send, just before it goes out or just after its answer came. */
interface Stall {
  readonly action: StepAction;
  readonly when: 'before' | 'after';
  readonly reached: () => void;
}

export interface WorkOptions {
  readonly timeoutMs?: number;
  /** Methods of the gate or of the Discord module that send with a `StepRef`, besides `SENDS`. */
  readonly sends?: readonly SendName[];
  /** More kinds of work and actions. Called again at every start. */
  readonly more?: (parts: {
    readonly records: Records;
    readonly gate: MediaGate;
    readonly discord: Discord;
    readonly guard: Guard;
  }) => {
    readonly plans: WorkPlans;
    readonly rules: AllStepRules;
  };
}

export async function startWork(options: WorkOptions = {}) {
  const world = await startWorld({ people: 4, movies: 10, timeoutMs: options.timeoutMs ?? 700 });
  const plan = (id: string, slots: Slot) => ({
    id: id as PlanId,
    name: id,
    role_id: world.discord.roles[id as 'sloop'] as DiscordId,
    slots,
  });
  const workload = new MediaWorkload();
  const passwords = new Set<string>();
  const log: string[] = [];
  const problems: string[] = [];
  let handed_messages = 0;
  /** What a test says that must not be in the database in a readable form. */
  const secrets = () => [...passwords, world.emby.key, world.jellyfin.key, world.discord.token];
  let shift = 0;
  let unanswered = 0;
  let stall: Stall | null = null;
  /** Every attempt that was handed over, also by an earlier process. */
  const sent = new Set<string>();
  /** Reads of the records that throw, as when a kept login cannot be decrypted. */
  const failing = new Set<keyof Records>();
  /** The commit after the answer to this action fails. */
  let breaks: StepAction | null = null;
  let broken = false;
  let open: { records: Records; gate: MediaGate; engine: Engine } | null = null;
  const now = () => Date.now() + shift;

  const discord = await world.join(() => makeDiscord({ observe_only: false }));
  const connection = {
    on: true,
    token: world.discord.token as Secret,
    application_id: world.discord.application_id as DiscordId,
    server_id: world.discord.server_id as DiscordId,
  };

  /** What is sent is committed, is sent once, and leaves while no transaction is open. */
  function guarded<T extends object>(
    part: T,
    state: { records: Records; changing: boolean },
    sends: readonly string[] = [...SENDS, ...(options.sends ?? [])],
  ): T {
    return new Proxy(part, {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (typeof value !== 'function') return value;
        const call = value.bind(target) as (...args: unknown[]) => unknown;
        if (!sends.includes(String(name))) {
          return (...args: unknown[]) => {
            if (state.changing) problems.push(`${String(name)} inside a transaction`);
            return call(...args);
          };
        }
        return async (first: SentStep | { readonly step: SentStep }, ...rest: unknown[]) => {
          const step = 'step' in first ? first.step : first;
          // One step can be handed to two methods: a copy opens its client, and then it is sent.
          const key = [String(name), step.work_id, step.n, step.attempt].join('/');
          if (state.changing) problems.push(`${step.action} was sent inside a transaction`);
          const row = state.records
            .steps(step.work_id)
            .find(({ n, attempt }) => n === step.n && attempt === step.attempt);
          if (row?.state !== 'sent') problems.push(`${step.action} was sent and not committed`);
          if (sent.has(key)) problems.push(`${step.action} was handed over twice`);
          sent.add(key);
          if (name === 'sendLogin' || name === 'sendEmbyOff') handed_messages++;
          for (const each of rest)
            if (each && typeof each === 'object' && 'password' in each)
              passwords.add(String(each.password));
          const holds = async (when: Stall['when']) => {
            if (stall?.action !== step.action || stall.when !== when) return;
            stall.reached();
            stall = null;
            await new Promise<never>((_, reject) => died.push(() => reject(new Error('gone'))));
          };
          await holds('before');
          const answer = await call(first, ...rest);
          // It is certain that this one did not leave, so it may be handed over again.
          const { state: came, ok } = (answer ?? {}) as { state?: string; ok?: boolean };
          if (came === 'not_sent' || came === 'nothing_sent' || ok === false) sent.delete(key);
          if (breaks === step.action) {
            breaks = null;
            broken = true;
          }
          await holds('after');
          return answer;
        };
      },
    });
  }
  let died: (() => void)[] = [];

  async function start(observe_only = false): Promise<void> {
    const real = await openRecords({ data_dir: world.folders.data, observe_only });
    const state = { records: real, changing: false };
    const records: Records = new Proxy(real, {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (failing.has(name as keyof Records))
          return () => {
            throw new Error('It cannot be read.');
          };
        if (name === 'change')
          return (write: Parameters<Records['change']>[0]) => {
            if (broken) {
              broken = false;
              throw new Error('The database is full.');
            }
            state.changing = true;
            try {
              return target.change(write);
            } finally {
              state.changing = false;
            }
          };
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    if (records.setting('jellyfin').state !== 'connected') save(records);
    const gate = createMediaGate({
      records,
      observe_only,
      workload,
      client_factory: world.clientFactory,
      now,
    });
    const parts = {
      records,
      gate: guarded(gate, state),
      discord: guarded(discord.now, state),
    };
    const read: RunReading = async (service) => {
      if (service === 'discord') throw new Error('Not asked for here.');
      const list = await gate.accounts(service);
      if (!list.whole) {
        return { ok: false, refusal: list.refusal };
      }
      readAccounts(records, service);
      return { ok: true, value: { at: list.read_at } };
    };
    const make = makeRules({ ...parts, read, unanswered: () => unanswered, now });
    const login = loginRules(parts);
    const guard: Guard = (part, sends) => guarded(part, state, sends);
    const more = options.more?.({ ...parts, guard });
    const engine = createEngine({
      records,
      observe_only,
      plans: { make: make.plan, send_login: login.plan, ...more?.plans },
      rules: {
        make_account: make.make_account,
        apply_template: make.apply_template,
        send_login: login.send_login,
        ...more?.rules,
      },
      now,
      log: (line) => log.push(line),
    });
    open = { records, gate, engine };
  }

  /** What a first setup saves. */
  function save(records: Records): void {
    const server = <S extends MediaServer>(kind: S) => ({
      state: 'connected' as const,
      url: world[kind].url,
      key: world[kind].key as Secret,
      server_id: world[kind].state.id as ServerId<S>,
    });
    records.change((change) => {
      change.saveSetting('jellyfin', {
        ...server('jellyfin'),
        key_name: null,
        public_url: PUBLIC_URL,
        template_id: world.jellyfin.template_id as ServerAccountId<'jellyfin'>,
      });
      change.saveSetting('emby', server('emby'));
      change.saveSetting('discord', connection);
      change.saveSetting('plans', {
        required_role_ids: [
          world.discord.roles.verified as DiscordId,
          world.discord.roles.tos as DiscordId,
        ],
        plans: [plan('sloop', 1), plan('brigantine', 2), plan('galleon', 3)],
      });
    });
    readPeople(records);
    readAccounts(records, 'emby');
    readAccounts(records, 'jellyfin');
  }

  /** What a reading of 2.1 would save, as far as these tests need it. */
  function readPeople(records: Records): void {
    const plans = records.setting('plans');
    const at = new Date(now()).toISOString() as Occasion;
    const members = new Map([...world.discord.gateway.members].filter(([, { bot }]) => !bot));
    records.change((change) => {
      for (const known of change.view().people)
        if (known.discord_id && !members.has(known.discord_id)) {
          const { id: _id, keep: _keep, created_at: _at, request_id: _request, ...rest } = known;
          change.readPerson({
            ...rest,
            discord_id: known.discord_id,
            in_server: false,
            plan: null,
            qualifies: false,
            qualifies_changed_at: known.qualifies ? at : known.qualifies_changed_at,
          });
        }
      for (const member of members.values()) {
        const roles = member.roles as DiscordId[];
        const known = change.view().people.find(({ discord_id }) => discord_id === member.id);
        const now_is = whoQualifies({ in_server: true, roles }, plans);
        const qualifies =
          now_is.state === 'not_known' ? (known?.qualifies ?? false) : now_is.state === 'yes';
        change.readPerson({
          discord_id: member.id as DiscordId,
          name: member.username,
          nickname: member.nick ?? null,
          display_name: null,
          joined_at: member.joined_at,
          name_changed_at: null,
          in_server: true,
          roles,
          plan: now_is.state === 'not_known' ? (known?.plan ?? null) : now_is.plan,
          plan_was: null,
          plan_smaller: false,
          plan_smaller_accounts: null,
          plan_changed_at: null,
          qualifies,
          qualifies_changed_at:
            known?.qualifies === qualifies ? known.qualifies_changed_at : qualifies ? at : null,
          ever_qualified: qualifies,
        });
      }
    });
  }

  function readAccounts(records: Records, server: MediaServer): void {
    const { state } = world[server];
    const at = new Date(now()).toISOString();
    records.change((change) => {
      for (const account of change.view().accounts)
        if (account.server === server && !state.accounts.has(account.account_id))
          change.readAccount({ ...account, missing_since: at });
      for (const { id, name, policy } of state.accounts.values())
        change.readAccount({
          server,
          server_id: state.id,
          account_id: id,
          name,
          protected: policy.IsAdministrator === true || id === world.jellyfin.template_id,
          last_seen_at: at,
          missing_since: null,
          is_on: policy.IsDisabled !== true,
        } as Parameters<typeof change.readAccount>[0]);
    });
  }

  await discord.now.apply(connection);
  await discord.now.readMembers([]);
  await start();

  const self = {
    world,
    log,
    connection,
    discord,
    plan,
    get records(): Records {
      return open!.records;
    },
    get engine(): Engine {
      return open!.engine;
    },
    now,
    set unanswered(value: number) {
      unanswered = value;
    },

    person(name: string) {
      const found = self.records.view().people.find((each) => each.name === name);
      if (!found) throw new Error('No such person.');
      return found;
    },
    keep: (name: string, keep: Keep) =>
      self.records.change((change) => change.setKeep(self.person(name).id, keep)),
    account(name: string): Account | undefined {
      const named = self.records
        .view()
        .accounts.filter((each) => each.server === 'jellyfin' && each.name === name);
      return named.find(({ missing_since }) => missing_since === null) ?? named[0];
    },
    /** The private messages to somebody that Discord took: the account each one signs in to. */
    delivered: (person: string): (string | null)[] =>
      world.discord.gateway.messages
        .filter(({ recipient, outcome }) => {
          return recipient === self.person(person).discord_id && outcome !== 'refused';
        })
        .map((message) => world.signInWith(message)),
    /** The state of the kept login, or null when none is kept. */
    login(name: string) {
      const id = self.account(name)?.id;
      return self.records.view().logins.find((each) => each.account_id === id)?.state ?? null;
    },
    link(server: MediaServer, account: string, person: string, slot: Slot = 1): void {
      const found = self.records
        .view()
        .accounts.find((each) => each.server === server && each.name === account)!;
      self.records.change((change) => change.linkAccount(found.id, self.person(person).id, slot));
    },
    read: (service: 'discord' | MediaServer) =>
      service === 'discord' ? readPeople(self.records) : readAccounts(self.records, service),

    create(work: NewWork): WorkId {
      const made = self.records.change((change) => change.createWork(work));
      if (made.how !== 'created') throw new Error(`The work was not made: ${made.how}`);
      return made.work.id;
    },
    /** Work of the owner that makes accounts, in these slots or with typed names. */
    make: (person: string, ...accounts: (Slot | NewAccount)[]): WorkId =>
      self.create({
        person_id: self.person(person).id,
        kind: 'make',
        asked: {
          accounts: accounts.map((each) =>
            typeof each === 'object' ? each : { slot: each, typed_name: null },
          ),
        },
        by: 'owner',
        request_id: `request-${Math.random()}`,
      }),
    send: (person: string, account: string): WorkId =>
      self.create({
        person_id: self.person(person).id,
        kind: 'send_login',
        asked: { account: self.account(account)!.id as AccountId<'jellyfin'> },
        by: 'owner',
        request_id: `request-${Math.random()}`,
      }),
    work: (id: WorkId): Work => self.records.work(id)!,
    /** `make_account done`, `send_login not_done not_a_member`, in order. */
    steps: (id: WorkId): string[] =>
      self.records
        .steps(id)
        .map(({ action, state, code }) => [action, state, code].filter(Boolean).join(' ')),
    history: (person: string): string[] =>
      self.records
        .history({ before: null, person_id: self.person(person).id, find: null, limit: 100 })
        .map(({ code }) => code)
        .reverse(),

    /** Lets the engine do all that it can do now. */
    async settle(): Promise<void> {
      self.engine.run();
      await self.engine.idle();
    },
    /** So much later. */
    async later(ms: number): Promise<void> {
      shift += ms;
      await self.settle();
    },
    /** Resolves when the next send of this action is held there. Only `kill` ends that. */
    stall: (action: StepAction, when: Stall['when']): Promise<void> =>
      new Promise((reached) => (stall = { action, when, reached })),

    /** The answer to the next send of this action cannot be saved. */
    failAfter: (action: StepAction): void => void (breaks = action),

    /** The process is gone: nothing more is saved, and what was sent has no reader. */
    async kill(): Promise<void> {
      const old = open!;
      open = null;
      old.records.close();
      old.gate.close();
      const closed = old.engine.close();
      for (const die of died) die();
      died = [];
      await closed;
    },
    /** The process ends in order. */
    async stop(): Promise<void> {
      const old = open!;
      open = null;
      const closed = old.engine.close();
      old.gate.close();
      await closed;
      old.records.close();
    },
    start,
    async restart(): Promise<void> {
      await self.kill();
      await start();
    },

    /** How many requests of this kind arrived. */
    arrived: (call: WorldCall['call']): number =>
      world.writes.filter((write) => write.call === call).length,

    /** No password, key or token stands anywhere in the files of the database, or in the log. */
    secretsInTheOpen(): string[] {
      const files = readdirSync(world.folders.data, { recursive: true, withFileTypes: true })
        // Reading the lock of the folder in this process would free it.
        .filter((file) => file.isFile() && file.name !== 'jellyport-1.lock')
        .map((file) => join(file.parentPath, file.name));
      return files
        .filter((file) => secrets().some((secret) => readFileSync(file).includes(secret)))
        .concat(log.filter((line) => secrets().some((secret) => line.includes(secret))));
    },
    passwords,
    failing,

    /**
     * `again`: what was written again on purpose, because the owner said "Try again" after a request
     * without an answer that did nothing, or because a proof was tried twice.
     */
    async close({ again = [] }: { readonly again?: readonly WorldCall['call'][] } = {}) {
      const leaks = open ? self.secretsInTheOpen() : [];
      try {
        if (open) await self.stop();
      } finally {
        await discord.stop();
        const writes = world.takeWrites();
        await world.close();
        if (problems.length) throw new Error(problems.join('\n'));
        if (leaks.length) throw new Error('A secret is readable: ' + leaks.join(', '));
        // The Discord module opens the chat for each message, also with the same person.
        const chats = writes.filter(({ call }) => call === 'open_chat').length;
        const twice = [...repeatedWrites(writes), ...repeatedRoutine(writes)]
          .map(({ call }) => call)
          .filter((call) => call !== 'open_chat' || chats > handed_messages);
        const unexpected = twice.filter((call) => !again.includes(call));
        if (unexpected.length) throw new Error('Written twice: ' + unexpected.join(', '));
        const missed = again.filter((call) => !twice.includes(call));
        if (missed.length) throw new Error('Not written twice: ' + missed.join(', '));
      }
    },
  };
  return self;
}
export type WorkWorld = Awaited<ReturnType<typeof startWork>>;
