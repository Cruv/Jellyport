/**
 * The start and the stop of the whole app (section 3 of docs/rewrite/design/04-architecture.md).
 *
 * Every part is made here, once, and given what it needs; none finds another by itself. This is also
 * the only file that asks whether it is an observe-only start (J), whether it is a demo, and where
 * the data folder is. There is no default folder.
 *
 * Start: look at the options, open the records, make the parts, and only then let the clocks run.
 * Stop: end what waits on a server, wait for what was sent, and close the records last.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import staticFiles from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type {
  Connected,
  CreateAppOptions,
  Discord,
  MakeDiscord,
  MediaGate,
  Records,
  RunAutomation,
  RunningApp,
  RunReading,
  RunWork,
  SavedState,
} from './contracts.js';
import { createAutomation } from './automation.js';
import {
  dailyImportDate,
  dailyImportSchedule,
  ImportCoordinator,
} from './daily-import-schedule.js';
import { openRecords } from './db/index.js';
import { claimDemoFolder, DemoServers, PRETEND_ROLES, refuseDemoData } from './demo.js';
import {
  backupStatus,
  DestinationCatalogs,
  filesReady,
  type JellyfinBackupState,
} from './destination-catalogs.js';
import {
  addMoreAccounts,
  bringBack,
  DEMO_DISCORD,
  demoRole,
  makeDemoDiscord,
  MORE_MEMBERS,
} from './discord/demo.js';
import { makeDiscord } from './discord/index.js';
import type { Time, TimeOfDay } from './http/answers.js';
import { FAILURE_OPTIONS, Refused } from './http/errors.js';
import { allowedHostNames, hostCheck, installGuard } from './http/guard.js';
import { planId, secret, templateId } from './http/input.js';
import { addRoutes } from './http/routes/index.js';
import { createLooks, type Backups } from './http/routes/parts.js';
import { JellyfinAuthClient } from './jellyfin-auth.js';
import { MediaWorkload } from './media-workload.js';
import { createMediaGate } from './media-gate.js';
import { MediaClient, type ClientFactory } from './media.js';
import { ObserveOnlyError } from './observe.js';
import { OwnCopy } from './own-copy.js';
import { createLinks } from './people/links.js';
import { matches, unansweredAccounts } from './people/matches.js';
import { createReadings } from './readings.js';
import { refuse } from './refuse.js';
import { createRoleNames, type RoleNames } from './role-names.js';
import { SettingsService } from './settings-service.js';
import {
  fileId,
  nightlySchedule,
  SourceSnapshots,
  type EmbyHistoryState,
} from './source-snapshots.js';
import { StartError } from './startup.js';
import { transfer } from './transfer.js';
import { accessRules, type AccessOptions } from './work/access.js';
import {
  createEngine,
  type AllStepRules,
  type Engine,
  type EngineOptions,
  type WorkPlans,
} from './work/engine.js';
import { loginRules, type LoginOptions } from './work/login.js';
import { makeRules, type MakeOptions } from './work/make.js';
import {
  lastCopyRunsOutAt,
  moveRules,
  turnOffRules,
  type MoveOptions,
  type NightlyFiles,
} from './work/move.js';

/** What automation is made with (F). */
export interface AutomationParts {
  readonly records: Records;
  readonly read: RunReading;
  /** After work was created. */
  readonly run_work: RunWork;
  /** How many accounts in "Whose account?" have no answer now. */
  readonly unanswered: () => number;
  readonly log: (line: string) => void;
}

export interface AppOptions extends CreateAppOptions {
  /**
   * In tests a stand-in for automation. Without it the app makes the real one (F), before the
   * readings start, so that a Discord reading of before this start begins nothing. It is called
   * after each complete reading that an event or the clock began, never twice at once, and is
   * neither made nor called in an observe-only start.
   */
  readonly automation?: (parts: AutomationParts) => RunAutomation;
  /**
   * In tests a stand-in. Without it a demo gets the pretend Discord of `server/discord/demo.ts`,
   * never the real one.
   */
  readonly makeDiscord?: MakeDiscord;
  /** One line with a code and a module. Never a name, an address or the text of an error. */
  readonly log?: (line: string) => void;
}

export interface JellyportApp extends RunningApp {
  /** Every route that answers, `GET /api/state`. */
  readonly routes: readonly string[];
}

/**
 * `true`, `false` or not set (7, "3.1 and 3.2 reviews"). A mistyped word must not start an ordinary
 * app where one that only looks was meant.
 */
function flag(value: string | undefined): boolean {
  switch ((value ?? '').trim().toLowerCase()) {
    case 'true':
      return true;
    case 'false':
    case '':
      return false;
    default:
      throw new StartError('flag_invalid');
  }
}

/** A commit's name, or nothing: what is told must not be whatever a file happens to hold. */
const revisionOf = (text: string | null): string | null =>
  text !== null && /^[a-f0-9]{40}$/.test(text.trim()) ? text.trim() : null;
/**
 * The commit this build was made from. The build of the image writes it beside the built server
 * (`dist/build-revision.txt`); a local build and a start from the sources have none.
 */
function builtFrom(): string | null {
  try {
    return revisionOf(readFileSync(new URL('../build-revision.txt', import.meta.url), 'utf8'));
  } catch {
    return null;
  }
}

/** Requests of more than this are refused, and those that take longer to arrive (4.1, safeguard 1). */
const MOST_BYTES = 64 * 1024;
const ARRIVES_WITHIN_MS = 30_000;
/**
 * Longer than any route waits for a silent server, so that it can still say so. The longest are
 * saving Emby, which asks twice, "Try again" after Discord failed, which reads every member, and
 * "Check", which has a limit of its own (`CHECK_ANSWERS_WITHIN_MS`): up to 60 s each.
 */
export const IDLE_MS = 75_000;

export async function createApp(options: AppOptions = {}): Promise<JellyportApp> {
  const { env } = process;
  const log = options.log ?? ((line: string) => console.error(line));
  const demo = options.demo ?? flag(env.JELLYPORT_DEMO);
  const observe_only = options.observeOnly ?? flag(env.JELLYPORT_OBSERVE_ONLY);
  const secure_cookie = options.secureCookie ?? flag(env.JELLYPORT_SECURE_COOKIE);
  const allowed_hosts = options.allowedHosts ?? allowedHostNames(env.JELLYPORT_ALLOWED_HOSTS);

  // What can be wrong with the options is said before anything is opened or written.
  hostCheck(allowed_hosts);
  const data_dir = options.dataDir ?? env.JELLYPORT_DATA_DIR ?? '';
  if (!data_dir.trim()) throw new StartError('data_dir_missing');
  if (demo) log('start demo');
  if (observe_only) log('start observe_only');
  const claimed: { demo?: ReturnType<typeof claimDemoFolder> } = {};
  const records = await openRecords({
    data_dir,
    observe_only,
    once_held: () => {
      if (demo) claimed.demo = claimDemoFolder(data_dir);
      else refuseDemoData(data_dir);
    },
  });
  /** What has been started so far, for a start that fails half-way too. */
  const parts: Running = { records, log };
  try {
    claimed.demo?.seal();
    return await assemble();
  } catch (error) {
    await stopAll(parts);
    throw error;
  }

  async function assemble(): Promise<JellyportApp> {
    const now = (): Time => new Date().toISOString();
    const own_copy = (parts.own_copy = new OwnCopy(data_dir));
    const demo_password = options.demoPassword ?? 'demo-jellyport';
    const pretend = demo
      ? new DemoServers({ admin: { username: 'admin', password: demo_password } })
      : null;
    const client_factory = options.clientFactory ?? pretend?.factory ?? null;
    const auth_client = options.authClient ?? pretend?.authentication ?? new JellyfinAuthClient();

    // --- what reaches outside ---
    const gate = (parts.gate = createMediaGate({
      records,
      observe_only,
      workload: new MediaWorkload(),
      client_factory,
    }));
    const discord = (parts.discord = (
      options.makeDiscord ?? (pretend ? demoDiscord(records, pretend) : makeDiscord)
    )({ observe_only }));
    // Before the first reading, which in a new demo is the one below.
    const role_names = createRoleNames();
    if (pretend)
      await connectDemo(
        { records, gate, role_names },
        pretend,
        options.makeDiscord ? null : discord,
      );

    // --- the two nightly files ---
    const schedule = (at: 'jellyfin' | 'emby_history') => () => {
      const backups = records.setting('backups');
      return { at: backups[at], keep: backups.keep };
    };
    const shared = {
      demo,
      clientFactory: backupClients(client_factory, observe_only),
      imports: new ImportCoordinator(),
    };
    const common = { in_use: () => records.filesInUse(), observe_only };
    // A file that has just been read may be the one that work waits for (D).
    const fileWasRead = () => setImmediate(() => engine.run());
    const emby_files = (parts.emby_files = new SourceSnapshots(
      {
        ...common,
        state: watched(records.savedState<EmbyHistoryState>('emby_history'), fileWasRead),
        connection: () => {
          const { emby } = records.connections();
          return emby.state === 'connected' ? emby : null;
        },
        schedule: schedule('emby_history'),
      },
      shared,
    ));
    const jellyfin_files = (parts.jellyfin_files = new DestinationCatalogs(
      {
        ...common,
        state: watched(records.savedState<JellyfinBackupState>('jellyfin_backup'), fileWasRead),
        connection: () => {
          const { jellyfin } = records.connections();
          return jellyfin.state === 'connected' ? jellyfin : null;
        },
        schedule: schedule('jellyfin'),
      },
      shared,
    ));
    const files: NightlyFiles = pretend
      ? demoFiles(records, pretend)
      : {
          ready: () => filesReady(emby_files, jellyfin_files),
          known: () => emby_files.known(),
          history: (...asked) => emby_files.history(...asked),
          items: (...asked) => jellyfin_files.items(...asked),
        };
    const backups: Backups = {
      ready: () => files.ready(),
      status: () => backupStatus(emby_files, jellyfin_files, own_copy.status()),
      run: (file) => (file === 'jellyfin' ? jellyfin_files : emby_files).run(),
      release: (attempt) => jellyfin_files.release(attempt),
    };

    // --- readings, answers and work ---
    const readings = (parts.readings = createReadings({
      records,
      gate,
      discord,
      role_names,
      on_read: async () => {
        engine.run(); // What waited for this service, or for somebody to come back.
        await decide();
      },
    }));
    const read = readings.run;
    const looks = createLooks({ records, backups, role_name: role_names.nameOf, now });
    const links = createLinks({
      records,
      now,
      leftHolds: looks.left_holds,
      listed: looks.listed,
      observe_only,
    });
    const unanswered = () => unansweredAccounts(links.list());
    const engine: Engine = (parts.engine = createEngine({
      records,
      observe_only,
      ...joinWork({ gate, discord, transfer, files, read, unanswered, log }),
      log,
    }));
    const settings = (parts.settings = new SettingsService({
      records,
      gate,
      auth_client,
      discord,
      run_reading: async (service) => {
        const outcome = await read(service);
        engine.run();
        return outcome;
      },
      unanswered,
      backup_status: backups.status,
      role_name: role_names.nameOf,
      demo,
    }));

    // --- automation ---
    const makeAutomation =
      options.automation ??
      ((given: AutomationParts) =>
        createAutomation({
          records: given.records,
          observe_only,
          run_work: given.run_work,
          unanswered: given.unanswered,
          log: given.log,
        }));
    const automation = observe_only
      ? null
      : makeAutomation({ records, read, run_work: engine.run, unanswered, log });
    // DECISION: it is asked after a reading of `on_read` alone. Whatever it could act on is seen by
    // a reading first, and the clock of the readings brings one even when nothing happens.
    let wanted = false;
    /** One at a time. A reading that ends meanwhile gets a round of its own after this one. */
    async function decide(): Promise<void> {
      wanted = true;
      if (!automation || parts.deciding) return;
      parts.deciding = (async () => {
        while (wanted && !parts.stopping) {
          wanted = false;
          await automation();
        }
      })();
      try {
        await parts.deciding;
      } catch {
        log('unexpected automation');
      } finally {
        parts.deciding = undefined;
      }
      engine.run();
    }

    // --- the web ---
    const web = (parts.web = Fastify({
      ...FAILURE_OPTIONS,
      logger: false,
      bodyLimit: MOST_BYTES,
      trustProxy: false,
      requestTimeout: ARRIVES_WITHIN_MS,
      connectionTimeout: IDLE_MS,
      // Fastify's own answer while it closes is a sentence. See `preHandler` below.
      return503OnClosing: false,
    }));
    const routes: string[] = [];
    web.addHook('onRoute', ({ method, url }) => {
      for (const each of [method].flat()) routes.push(`${each} ${url}`);
    });
    const guard = await installGuard(web, {
      records,
      auth_client,
      gate,
      secure_cookie,
      demo_password: demo ? demo_password : null,
      build_revision:
        options.buildRevision === undefined ? builtFrom() : revisionOf(options.buildRevision),
      allowed_hosts,
      on_paired: () => {
        settings.findFolders();
        void read('jellyfin').then(engine.run, () => {});
      },
      log,
    });
    // After the guard has let somebody in. What was asked for before the stop goes on to its end.
    web.addHook('preHandler', async () => {
      if (parts.stopping) throw new Refused(refuse('busy', { work_id: null }));
    });
    addRoutes(web, {
      records,
      looks,
      links,
      engine,
      read,
      settings,
      backups,
      guard,
      observe_only,
      log,
    });
    await addPages(web, resolve(options.staticDir ?? 'dist/client'));
    await web.ready();

    // --- from here on things happen by themselves ---
    // None of these waits for another: a server that does not answer holds up only its own (3.2-B1).
    own_copy.start();
    settings.findFolders();
    void discord.apply(records.setting('discord')).catch(() => log('unexpected discord'));
    readings.start();
    for (const nightly of [emby_files, jellyfin_files])
      void nightly.start().catch(() => log('unexpected nightly'));
    engine.run();
    parts.clock = startClock(records, engine.run);

    return {
      routes,
      listen: (to) => web.listen(to),
      close: () => (parts.stopped ??= stopAll(parts)),
    };
  }
}

// --- the work --------------------------------------------------------------------------------------

/**
 * Every plan and every rule of the engine, in the one table it has by action. Two of them are joined:
 * `make_account` is the one of the moves, which asks the plain one and looks at the files first;
 * `turn_off` is that of End Emby for End Emby and that of the plain turn-off for the rest.
 */
export function joinWork({
  log,
  now,
  ...parts
}: Pick<EngineOptions, 'log' | 'now'> &
  MakeOptions &
  Omit<MoveOptions, 'make'> &
  AccessOptions &
  LoginOptions): { readonly plans: WorkPlans; readonly rules: AllStepRules } {
  const { gate, discord, read, unanswered, files } = parts;
  const at = { ...(now && { now }) };
  const make = makeRules({ gate, discord, read, unanswered, ...at });
  const move = moveRules({
    gate,
    discord,
    transfer: parts.transfer,
    files,
    read,
    make,
    ...(log && { log }),
    ...at,
  });
  const access = accessRules({ gate, discord, read, ...at });
  const login = loginRules({ gate, discord });
  return {
    plans: {
      make: make.plan,
      send_login: login.plan,
      move: move.move,
      copy: move.copy_again,
      end_emby: move.end_emby,
      ...access.plans,
    },
    rules: {
      make_account: move.make_account,
      apply_template: make.apply_template,
      send_login: login.send_login,
      copy: move.copy,
      send_emby_off: move.send_emby_off,
      turn_on: access.rules.turn_on,
      turn_off: turnOffRules(move.turn_off, access.rules.turn_off),
    },
  };
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The engine has no clock for work that waits for a file (2.7). So it is called once an hour whatever
 * the switches say, and when the first last copy has waited long enough. That is asked again every
 * minute, because the work changes; a time that has passed already then costs one look a minute.
 */
export function startClock(records: Pick<Records, 'view'>, run: RunWork): () => void {
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const runs_out = lastCopyRunsOutAt(records.view().work);
    if (now - last < HOUR_MS && !(runs_out !== null && Date.parse(runs_out) <= now)) return;
    if (now - last >= HOUR_MS) last = now;
    run();
  }, MINUTE_MS);
  timer.unref();
  return () => clearInterval(timer);
}

// --- the nightly files --------------------------------------------------------------------------------

/** Says so when another file is the newest one, once it is saved. */
export function watched<T extends { readonly generations: readonly (string | { id: string })[] }>(
  state: SavedState<T>,
  another: () => void,
): SavedState<T> {
  const newest = (value: T | null) => {
    const file = value?.generations[0];
    return typeof file === 'object' ? file.id : file;
  };
  let known = newest(state.load());
  return {
    load: () => state.load(),
    save(value) {
      state.save(value);
      const file = newest(value);
      if (file === known) return;
      known = file;
      if (file !== undefined) another();
    },
  };
}

/**
 * The clients that the nightly files use, which do not go through the gate (J).
 * CONTRACT: the design lets the gate and the sign-in and backup clients import `MediaClient`. The
 * nightly classes take a factory, so the backup client is made here.
 *
 * Both classes refuse by themselves to ask for a backup in an observe-only start. This is the second
 * lock on the one request that writes.
 */
export function backupClients(factory: ClientFactory | null, observe_only: boolean): ClientFactory {
  return (url, key, kind) => {
    const client = factory?.(url, key, kind) ?? new MediaClient(url, key, kind);
    if (observe_only)
      client.createJellyfinBackup = async () => {
        throw new ObserveOnlyError();
      };
    return client;
  };
}

// --- the demo ------------------------------------------------------------------------------------------

/** The pretend Discord, with what it has to know of the rest of the demo. */
const demoDiscord = (records: Records, servers: DemoServers): MakeDiscord =>
  makeDemoDiscord({
    people: [...servers.people, ...MORE_MEMBERS],
    roles: PRETEND_ROLES,
    known: new Map(records.view().people.map((person) => [person.discord_id, person.joined_at])),
    joining: () => {
      const view = records.view();
      const { on_since } = view.settings.switches.make;
      return on_since !== null && !unansweredAccounts(matches(view, new Date().toISOString()));
    },
    night: () => servers.nextNight(),
  });

interface DemoParts {
  readonly records: Records;
  readonly gate: MediaGate;
  readonly role_names: RoleNames;
}

/**
 * Connects a new demo to its two pretend servers and reads its people from the pretend Discord, null
 * if it has another one. A demo that is started again gets its servers back as they were.
 */
async function connectDemo(
  parts: DemoParts,
  servers: DemoServers,
  discord: Discord | null,
): Promise<void> {
  const { records, gate } = parts;
  addMoreAccounts(servers);
  if (records.setting('jellyfin').state === 'connected') return bringBack(servers, records.view());
  const { emby, jellyfin, template_id, folders } = servers;
  const keyOf = secret(4096);
  const [emby_key, jellyfin_key] = [keyOf(emby.key), keyOf(jellyfin.key)];
  const emby_is = await gate.identify('emby', emby.url, emby_key);
  const jellyfin_is = await gate.identify('jellyfin', jellyfin.url, jellyfin_key);
  if (!emby_is.ok || !jellyfin_is.ok) throw new Error('The demo has no servers.');
  if (discord) await readDemoPeople(parts, discord);
  const connected = {
    state: 'connected',
    url: jellyfin.url,
    key: jellyfin_key,
    server_id: jellyfin_is.value,
  } as const;
  records
    .savedState<JellyfinBackupState>('jellyfin_backup')
    .save(await lostBackup(connected, records.setting('backups').jellyfin, servers));
  // Last, because it says that all of this is done.
  records.change((change) => {
    change.saveSetting('emby', {
      state: 'connected',
      url: emby.url,
      key: emby_key,
      server_id: emby_is.value,
    });
    change.saveSetting('jellyfin', {
      ...connected,
      key_name: null,
      public_url: jellyfin.url,
      template_id: templateId(template_id),
    });
    change.saveSetting('folders', folders);
  });
}

/**
 * The first people of a demo, read twice by the real readings.
 *
 * DECISION: the first reading goes by fewer required roles than the demo has afterwards. So somebody
 * qualified once and does not now, and the question about it is worked out and not written. Both
 * switches stay off, as on a real first day (7, "3.3 review").
 */
async function readDemoPeople(parts: DemoParts, discord: Discord): Promise<void> {
  const { records } = parts;
  const { application_id, server_id, token } = DEMO_DISCORD;
  const connection = { on: true, token: secret(100)(token), application_id, server_id };
  const plans = (['sloop', 'brigantine', 'galleon'] as const).map((role, n) => ({
    id: planId(role),
    name: PRETEND_ROLES[role],
    role_id: demoRole(role),
    slots: ([1, 2, 3] as const)[n]!,
  }));
  await discord.apply(connection);
  const readings = createReadings({ ...parts, discord });
  for (const required of [['verified'], ['verified', 'tos']] as const) {
    records.change((change) => {
      change.saveSetting('discord', connection);
      change.saveSetting('plans', { required_role_ids: required.map(demoRole), plans });
    });
    if (!(await readings.run('discord')).ok) throw new Error('The demo has no people.');
  }
  await readings.close();
}

/**
 * The backup of last night, about which nobody knows more than that Jellyfin was asked for it. The
 * real class writes the state, as it does at night and after an answer that fits no backup. Only its
 * times are moved into the night here.
 */
async function lostBackup(
  connection: Connected<'jellyfin'>,
  at: TimeOfDay,
  servers: DemoServers,
): Promise<JellyfinBackupState> {
  const nightly = nightlySchedule(at, true);
  // The latest night that is long over.
  const { next_run_at } = dailyImportSchedule(nightly, undefined, Date.now() - 30 * 3_600_000);
  const night = Date.parse(next_run_at!);
  // No backup in the list has this name, so nobody can tell which one was made.
  const useless = {
    name: '',
    created_at: '',
    database: true,
    metadata: false,
    trickplay: false,
    subtitles: false,
  } as const;
  return new Promise((resolve, reject) => {
    const save = (value: JellyfinBackupState) => {
      const state = structuredClone(value);
      const { backup_creation: asked } = state;
      if (asked?.phase !== 'uncertain') return;
      const waited = Date.parse(asked.deadline_at) - Date.parse(asked.started_at);
      asked.started_at = state.last_attempt_at = new Date(night).toISOString();
      asked.deadline_at = state.last_finished_at = new Date(night + waited).toISOString();
      resolve(state);
    };
    new DestinationCatalogs(
      {
        state: { load: () => null, save },
        connection: () => connection,
        schedule: () => ({ at, keep: 1 }),
        in_use: () => new Set(),
        observe_only: false, // Only the pretend Jellyfin is asked.
      },
      {
        clientFactory: (...given) => {
          const client = servers.factory(...given);
          client.createJellyfinBackup = async () => useless;
          return client;
        },
      },
    )
      .refresh(true, dailyImportDate(night, nightly.time_zone))
      .catch(reject);
  });
}

/** What the helper would have read. A demo has no helper and never starts an import (3.2-X5). */
function demoFiles(records: Records, servers: DemoServers): NightlyFiles {
  const saved = () =>
    servers.saved({ history: fileId('demo-history'), items: fileId('demo-items') });
  return {
    ready: async () => saved().ready,
    known: () => saved().ready.known_history,
    async history(_file, account_id) {
      const { server_id } = records.setting('emby');
      const history = server_id && saved().history({ server_id, account_id });
      const facts = { reason: 'account_not_in_file', made_at: null } as const;
      return history
        ? { ok: true, value: history }
        : { ok: false, refusal: refuse('history_not_ready', facts) };
    },
    async items() {
      const { server_id } = records.setting('jellyfin');
      return server_id
        ? { ok: true, value: saved().items(server_id) }
        : { ok: false, refusal: refuse('items_not_ready', { reason: 'no_file', made_at: null }) };
    },
  };
}

// --- the interface ------------------------------------------------------------------------------------

/** The built interface: `/`, and one route for all its files. Without a build both say `not_found`. */
async function addPages(web: FastifyInstance, folder: string): Promise<void> {
  if (existsSync(resolve(folder, 'index.html'))) {
    await web.register(staticFiles, { root: folder, index: false });
    web.get('/', (_request, reply) => reply.sendFile('index.html'));
    return;
  }
  const missing = async () => {
    throw new Refused(refuse('not_found'));
  };
  web.get('/', missing);
  web.get('/*', missing);
}

// --- the stop -------------------------------------------------------------------------------------------

interface Running {
  readonly records: Records;
  readonly log: (line: string) => void;
  own_copy?: OwnCopy;
  gate?: MediaGate;
  discord?: Discord;
  emby_files?: SourceSnapshots;
  jellyfin_files?: DestinationCatalogs;
  readings?: ReturnType<typeof createReadings>;
  engine?: Engine;
  settings?: SettingsService;
  deciding?: Promise<void> | undefined;
  web?: FastifyInstance;
  clock?: () => void;
  stopping?: boolean;
  stopped?: Promise<void>;
}

/** So long a request that is still being answered may go on, before its connection is cut. */
const GRACE_MS = 5_000;
/** The container is stopped after 35 seconds. By then the records have to be closed. */
const LIMIT_MS = 25_000;

/**
 * In order: nothing new begins; the gate and Discord end what waits on them; what was sent has its
 * answer written down; and the records close last, so that nothing can be written after. A part that
 * does not end within the limit is left behind, and finds the records closed. So does a handler of a
 * request that outlives the stop: it logs `unexpected db/read` and saves nothing.
 */
async function stopAll(parts: Running): Promise<void> {
  parts.stopping = true;
  parts.clock?.();
  const { web, gate, discord, engine, readings, settings, records } = parts;
  const waiting = new Set<string>();
  const wait = async (name: string, ended: () => unknown) => {
    waiting.add(name);
    try {
      await ended();
    } catch {
      parts.log(`unexpected stop ${name}`);
    }
    waiting.delete(name);
  };
  // `close` stops listening at once, before the first wait.
  const answered = wait('web', () => web?.close());
  gate?.close();
  const cut = setTimeout(() => web?.server.closeAllConnections(), GRACE_MS);
  // A connection whose request was answered just now would be kept for the next one.
  const idle = setInterval(() => web?.server.closeIdleConnections(), 200);
  let limit: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all([
      answered,
      wait('discord', () => discord?.close()),
      wait('engine', () => engine?.close()),
      wait('readings', () => readings?.close()),
      // A save that was being answered can still begin something.
      wait('settings', () => answered.then(() => settings?.settled())),
      wait('automation', () => parts.deciding),
      wait('emby_files', () => parts.emby_files?.stop()),
      wait('jellyfin_files', () => parts.jellyfin_files?.stop()),
      wait('own_copy', () => parts.own_copy?.close()),
    ]),
    new Promise<void>((resolve) => (limit = setTimeout(resolve, LIMIT_MS))),
  ]);
  clearTimeout(cut);
  clearInterval(idle);
  clearTimeout(limit);
  if (waiting.size > 0) parts.log(`stop limit ${[...waiting].join(' ')}`);
  records.close();
}
