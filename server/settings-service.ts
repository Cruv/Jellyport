/**
 * Everything behind Setup (decisions C, E, F and G of docs/rewrite/design/04-architecture.md): save
 * and test a connection, disconnect and forget Emby, plans, times, switches, and the folders shown.
 *
 * - What it changes is in our own records. From the media servers it only reads, and so do its
 *   questions to Discord. One save causes one write there: with Discord on, `apply` makes the
 *   connection, and each connection empties the bot's command list (G).
 * - Whatever waited for an outside server asks the session again, and compares `seen` again inside
 *   the transaction, so that nothing which changed meanwhile is overwritten.
 * - No answer holds a secret. A saved one is only "set".
 */
import { isDeepStrictEqual } from 'node:util';
import type {
  Discord,
  MediaGate,
  Reading,
  Records,
  RecordsChange,
  RecordsView,
  Result,
  RunReading,
  SessionStillGood,
  SettingValues,
} from './contracts.js';
import type {
  BackupStatus,
  DiscordFound,
  DiscordId,
  PlanSettings,
  Refusal,
  RouteBodies,
  Service,
  ServiceStatus,
  SettingsAnswer,
  SetupFact,
  Switch,
  SwitchChangedBecause,
  Time,
} from './http/answers.js';
import { SWITCHES } from './http/answers.js';
import type { ReadingCode, RouteCode } from './http/codes.js';
import { jellyfinRefusal } from './http/errors.js';
import {
  address,
  discordId,
  embyServerId,
  flag,
  list,
  nullable,
  object,
  oneOf,
  planId,
  type Reader,
  secret,
  seen,
  slot,
  templateId,
  text,
  whole,
} from './http/input.js';
import { nameKey } from './identity.js';
import type { JellyfinAuthentication } from './jellyfin-auth.js';
import { plainId } from './names.js';
import { notCoveredBy, slotsCovered, stillUncovered } from './people/facts.js';
import { seenOfSetting, type SeenSetting } from './people/seen.js';
import { refuse } from './refuse.js';
import type { RoleNameOf } from './role-names.js';
import { proposePaths } from './setup-paths.js';

/** A switch is turned on only with a complete reading younger than this (F). */
const FRESH_MS = 15 * 60_000;
const MOST_PLANS = 20;

// --- the bodies ------------------------------------------------------------------------------

type SettingsRoute = Extract<
  keyof RouteBodies,
  `PUT /api/settings/${string}` | `POST /api/settings/${string}`
>;

const key = nullable(secret(4096));
const time = object({ hour: whole(0, 23), minute: whole(0, 59) });

/**
 * How the body of each settings route is read: exactly these fields, of these types and in these
 * ranges, or `bad_request`. For 3.2.
 */
export const SETTINGS_BODIES: { readonly [R in SettingsRoute]: Reader<RouteBodies[R]> } = {
  'PUT /api/settings/jellyfin': object({
    seen,
    url: address,
    key,
    public_url: nullable(address),
    template_id: nullable(templateId),
  }),
  'PUT /api/settings/emby': object({ seen, url: address, key }),
  'PUT /api/settings/discord': object({
    seen,
    on: flag,
    token: key,
    server_id: nullable(discordId),
  }),
  'PUT /api/settings/plans': object({
    seen,
    required_role_ids: list(discordId, MOST_PLANS),
    plans: list(
      object({ id: planId, name: text(64), role_id: nullable(discordId), slots: slot }),
      MOST_PLANS,
    ),
  }),
  // DECISION: the design names no upper limit for the files kept. A year of nights.
  'PUT /api/settings/backups': object({
    seen,
    jellyfin: time,
    emby_history: time,
    keep: whole(1, 365),
  }),
  'PUT /api/settings/switches': object({ seen, switch: oneOf(SWITCHES), on: flag }),
  'POST /api/settings/emby/disconnect': object({ seen }),
  'POST /api/settings/emby/forget': object({ seen, server_id: embyServerId }),
  'POST /api/settings/discord/look': object({ token: key, server_id: nullable(discordId) }),
};

type Body<R extends SettingsRoute> = RouteBodies[R];

// --- the service -----------------------------------------------------------------------------

export interface SettingsOptions {
  readonly records: Pick<Records, 'setting' | 'connections' | 'view' | 'change'>;
  readonly gate: Pick<MediaGate, 'identify' | 'accounts' | 'accountsAt' | 'folders'>;
  readonly auth_client: Pick<JellyfinAuthentication, 'validateApiKey'>;
  readonly discord: Pick<Discord, 'apply' | 'lookUp'>;
  readonly run_reading: RunReading;
  /** How many accounts in "Whose account?" have no answer now, from the matching (F). */
  readonly unanswered: () => number;
  readonly backup_status: () => Promise<BackupStatus>;
  /** What a chosen role was called at the last whole reading. */
  readonly role_name: RoleNameOf;
  readonly demo: boolean;
  /** For tests. */
  readonly now?: () => number;
}

const DONE = { ok: true, value: undefined } as const;
const no = <C extends RouteCode>(refusal: Refusal<C>) => ({ ok: false, refusal }) as const;

/** What a save answers. After a yes the route answers `SettingsService.answer`. */
export type Saved = Result<void, RouteCode>;

export class SettingsService {
  /** What goes on after an answer: connecting to Discord, a reading, looking at the folders. */
  private readonly following = new Set<Promise<void>>();

  constructor(private readonly options: SettingsOptions) {}

  private time(): Time {
    return new Date(this.options.now?.() ?? Date.now()).toISOString();
  }

  // --- saving a connection -------------------------------------------------------------------

  async saveJellyfin(
    body: Body<'PUT /api/settings/jellyfin'>,
    still_good: SessionStillGood,
  ): Promise<Saved> {
    const { records, gate, auth_client } = this.options;
    const refused = this.refused('jellyfin', body);
    if (refused) return refused;
    const saved = records.setting('jellyfin');
    // First setup and the command in the container are the only ways to pair it (E).
    if (saved.state !== 'connected') return no(refuse('setup_needed'));
    const { url, public_url, template_id } = body;
    const key = body.key ?? saved.key;
    let key_name;
    try {
      // It compares the server's ID before it sends the key.
      ({ apiKeyName: key_name } = await auth_client.validateApiKey(url, key, saved.server_id));
    } catch (error) {
      const rejected = refuse('media_refused', { server: 'jellyfin' });
      return no(jellyfinRefusal(error, { 400: rejected, 401: rejected, 403: rejected }));
    }
    // DECISION: only a newly chosen template is checked. One that became unusable is a fact that
    // Setup shows, and must not keep the owner from saving another field.
    // The ID is saved as Jellyfin lists it, whatever form was given: the make and the gate ask the
    // server for the template by the saved ID, and the make compares it as it is. The same one
    // written otherwise is no new choice and keeps the saved form.
    let chosen = template_id === null ? null : saved.template_id;
    if (template_id !== null && !sameId(template_id, saved.template_id)) {
      const accounts = await gate.accountsAt('jellyfin', url, key);
      if (!accounts.whole) return no(accounts.refusal);
      if (accounts.server_id !== saved.server_id)
        return no(refuse('wrong_server', { server: 'jellyfin' }));
      const listed = accounts.accounts.find(
        (a) => a.usable_as_template && sameId(a.account_id, template_id),
      );
      if (!listed) return no(refuse('template_unusable'));
      chosen = listed.account_id;
    }
    const session = await still_good();
    if (!session.ok) return session;
    const result = this.save('jellyfin', body, (change) => {
      const { state, server_id } = saved;
      const next = { state, url, key, server_id, key_name, public_url, template_id: chosen };
      change.saveSetting('jellyfin', next);
    });
    if (!result.ok) return result;
    this.readAgain('jellyfin');
    this.findFolders();
    return result;
  }

  async saveEmby(
    body: Body<'PUT /api/settings/emby'>,
    still_good: SessionStillGood,
  ): Promise<Saved> {
    const { records, gate } = this.options;
    const refused = this.refused('emby', body);
    if (refused) return refused;
    const saved = records.setting('emby');
    const key = body.key ?? saved.key;
    if (key === null) return no(refuse('bad_request'));
    // Only a saved ID proves that another address is the server of the saved key. A carried
    // connection that was never read has none, so there the key must be typed.
    if (body.key === null && saved.server_id === null && body.url !== saved.url)
      return no(refuse('bad_request'));
    // What counts is the ID that the server itself answers, not its address (E). The gate compares it
    // with the saved one, before the key is sent and again after.
    const found = await gate.identify('emby', body.url, key, saved.server_id);
    if (!found.ok) return found;
    const server_id = found.value;
    // What the gate cannot know, because it is only asked about an Emby.
    // DECISION: our own Jellyfin is refused too. It understands much of what is sent to an Emby,
    // and then "turn Emby off" would turn off a Jellyfin account.
    const jellyfin_id: string | null = records.setting('jellyfin').server_id;
    if (server_id === jellyfin_id) return no(refuse('wrong_server', { server: 'emby' }));
    const session = await still_good();
    if (!session.ok) return session;
    const result = this.save('emby', body, (change) =>
      change.saveSetting('emby', { state: 'connected', url: body.url, key, server_id }),
    );
    if (!result.ok) return result;
    this.readAgain('emby');
    this.findFolders();
    return result;
  }

  async saveDiscord(
    body: Body<'PUT /api/settings/discord'>,
    still_good: SessionStillGood,
  ): Promise<Saved> {
    const { records, discord } = this.options;
    const refused = this.refused('discord', body);
    if (refused) return refused;
    const saved = records.setting('discord');
    const { on, server_id } = body;
    const token = body.token ?? saved.token;
    let application_id = token === saved.token ? saved.application_id : null;
    // To switch it off nothing is asked, and no connection is open while it is off (C). Choosing a
    // role and `look` still ask, because the owner asks at that moment.
    if (on) {
      if (token === null || server_id === null) return no(refuse('bad_request'));
      const found = await discord.lookUp(token, server_id);
      if (!found.ok) return found;
      ({ application_id } = found.value);
      const session = await still_good();
      if (!session.ok) return session;
    }
    const next = { on, token, application_id, server_id };
    const result = this.save('discord', body, (change) => {
      change.saveSetting('discord', next);
      // Another bot token alone changes nothing here: the server and the roles are the same (F).
      if (server_id === saved.server_id) return;
      this.turnOffSwitches(change, 'discord_changed');
      eraseBaseline(change, 'server');
    });
    if (!result.ok) return result;
    this.follow(async () => {
      // Also when the connection did not come up: the reading tries again and saves the reason.
      await discord.apply(next).catch(() => {});
      if (on) await this.options.run_reading('discord');
    });
    return result;
  }

  /** The servers and ordinary roles of a bot, for choosing. It saves nothing. */
  async look({
    token,
    server_id,
  }: Body<'POST /api/settings/discord/look'>): Promise<Result<DiscordFound, RouteCode>> {
    // A real token must not be typed into a demo.
    if (this.options.demo) return no(refuse('demo'));
    const known = token ?? this.options.records.setting('discord').token;
    if (known === null) return no(refuse('not_connected', { service: 'discord' }));
    return this.options.discord.lookUp(known, server_id);
  }

  // --- disconnecting and forgetting Emby -------------------------------------------------------

  /** Erases the key. The server's ID and every record stay (E). */
  disconnectEmby(body: Body<'POST /api/settings/emby/disconnect'>): Saved {
    const refused = this.refused('emby', body);
    if (refused) return refused;
    const { state, url, key, server_id } = this.options.records.setting('emby');
    // One that was never verified can hold a key too.
    if (state === 'not_connected' && key === null)
      return no(refuse('not_connected', { service: 'emby' }));
    return this.options.records.change((change) => {
      change.saveSetting('emby', { state: 'not_connected', url, key: null, server_id });
      this.turnOffSwitches(change, 'emby_disconnected');
      change.addHistory({
        person_id: null,
        code: 'server_disconnected',
        facts: { server: 'emby' },
      });
      return DONE;
    });
  }

  /**
   * Removes the records of a replaced Emby from our own database, and sends nothing to anybody (E).
   * DECISION: the folder pairs stay. They are shown and not edited, and may have been carried.
   */
  forgetEmby(body: Body<'POST /api/settings/emby/forget'>): Saved {
    const refused = this.refused('emby', body);
    if (refused) return refused;
    return this.options.records.change((change) => {
      const forgotten = change.forgetServer('emby', body.server_id);
      if (!forgotten.ok) return forgotten;
      const { accounts } = forgotten.value;
      change.addHistory({
        person_id: null,
        code: 'server_forgotten',
        facts: { server: 'emby', accounts },
      });
      return DONE;
    });
  }

  // --- plans, times and switches ---------------------------------------------------------------

  /** A changed number changes nobody: `SettingsAnswer` says how many it concerns (F). */
  async savePlans(
    body: Body<'PUT /api/settings/plans'>,
    still_good: SessionStillGood,
  ): Promise<Saved> {
    const { records, discord } = this.options;
    const refused = this.refused('plans', body);
    if (refused) return refused;
    const next: PlanSettings = { required_role_ids: body.required_role_ids, plans: body.plans };
    if (!sound(next)) return no(refuse('bad_request'));
    const saved = records.setting('plans');
    const { token, server_id } = records.setting('discord');
    const known = new Set(rolesOf(saved));
    // A saved role is not asked about again. The look-up leaves out one that became an
    // administrator's, which still counts as present; a reading says when one is really gone (F).
    const chosen = rolesOf(next).filter((id) => !known.has(id));
    if (chosen.length > 0) {
      if (token === null || server_id === null)
        return no(refuse('not_connected', { service: 'discord' }));
      const found = await discord.lookUp(token, server_id);
      if (!found.ok) return found;
      const there = new Set(found.value.roles.map((role) => role.id));
      const role_ids = chosen.filter((id) => !there.has(id));
      if (role_ids.length > 0) return no(refuse('role_missing', { role_ids }));
      const session = await still_good();
      if (!session.ok) return session;
      // The roles were read in this server.
      if (records.setting('discord').server_id !== server_id) return this.changed('plans');
    }
    const other_roles = rolesSay(next) !== rolesSay(saved);
    const result = this.save('plans', body, (change) => {
      shortenDecreases(change, next);
      change.saveSetting('plans', next);
      if (!other_roles) return;
      this.turnOffSwitches(change, 'discord_changed');
      eraseBaseline(change, 'roles');
    });
    if (result.ok && other_roles) this.readAgain('discord');
    return result;
  }

  saveBackups(body: Body<'PUT /api/settings/backups'>): Saved {
    const { jellyfin, emby_history, keep } = body;
    return (
      this.refused('backups', body) ??
      this.save('backups', body, (change) =>
        change.saveSetting('backups', { jellyfin, emby_history, keep }),
      )
    );
  }

  /** Nothing waits in here, so what was checked is what is saved. */
  setSwitch({ switch: which, on, ...body }: Body<'PUT /api/settings/switches'>): Saved {
    const { records } = this.options;
    // The one setting that a demo saves too, by the same rules (7, "3.3 review").
    if (body.seen !== seenOfSetting('switches', records.setting('switches')))
      return this.changed('switches');
    // Already as wanted: the time it was turned on is not moved, and nothing happened.
    if ((records.setting('switches')[which].on_since !== null) === on) return DONE;
    if (on) {
      const why = this.switchRefusal(records.view(), which);
      if (why) return no(why);
    }
    return records.change((change) => {
      this.writeSwitch(change, which, on, 'owner');
      return DONE;
    });
  }

  /** Why a switch cannot be turned on now (F). */
  private switchRefusal(
    { settings, readings: { discord: reading, emby, jellyfin } }: RecordsView,
    which: Switch,
  ): NonNullable<SettingsAnswer['switches']['refused'][Switch]> | null {
    if (settings.discord.on && reading?.code === 'role_missing') return roleMissing();
    const age = Date.parse(this.time()) - Date.parse(reading?.finished_at ?? '');
    // A time still to come, after the clock was set back, is not recent either.
    if (!settings.discord.on || !reading?.baseline_at || !(age >= 0 && age < FRESH_MS))
      return refuse('no_baseline');
    if (which === 'turn_off') return null;
    // Of a server that was never read, nobody knows how many accounts have no answer.
    if (
      (settings.emby.connected && !emby?.finished_at) ||
      (settings.jellyfin.connected && !jellyfin?.finished_at)
    )
      return refuse('no_baseline');
    const unanswered = this.options.unanswered();
    if (unanswered > 0) return refuse('matching_open', { unanswered });
    if (settings.jellyfin.template_id !== null) return null;
    return settings.jellyfin.chosen_template_id === null
      ? refuse('no_template')
      : refuse('template_unusable');
  }

  /**
   * Writes one switch, and passes over the automatic work of one that is turned off (F). The time
   * is always the present one, so that automation acts only on what is seen from here on.
   */
  private writeSwitch(
    change: RecordsChange,
    which: Switch,
    on: boolean,
    because: SwitchChangedBecause,
  ): void {
    const switches = change.setting('switches');
    const next = on
      ? { on_since: this.time(), ever_on: true }
      : { on_since: null, ever_on: switches[which].ever_on };
    change.saveSetting('switches', { ...switches, [which]: next });
    change.addHistory({
      person_id: null,
      code: 'switch_changed',
      facts: { switch: which, on, because },
    });
    if (!on) passOver(change, which);
  }

  /** Never on again by itself, also when the old server or role comes back. */
  private turnOffSwitches(change: RecordsChange, because: SwitchChangedBecause): void {
    const switches = change.setting('switches');
    for (const which of SWITCHES)
      if (switches[which].on_since !== null) this.writeSwitch(change, which, false, because);
      // What was held before the switch was turned off elsewhere has lost its reason as well.
      else passOver(change, which);
  }

  // --- folders ---------------------------------------------------------------------------------

  /**
   * Saves the pairs that both libraries themselves show, if there are none yet (E). 3.2 also calls
   * it when the app starts and after first setup. Nobody waits for it but `settled`, and no failure
   * comes out of it: there are then still no pairs, and titles are matched by their IDs.
   */
  findFolders(): void {
    this.follow(() => this.pairFolders());
  }

  private async pairFolders(): Promise<void> {
    const { records, gate, demo } = this.options;
    if (demo || records.setting('folders').length > 0) return;
    const { jellyfin, emby, discord } = records.connections();
    if (jellyfin.state !== 'connected' || emby.state !== 'connected') return;
    const read = await gate.folders();
    if (!read.ok) return;
    const secrets = [jellyfin.key, emby.key, ...(discord.token ? [discord.token] : [])];
    // It throws on a list that it does not understand.
    const pairs = proposePaths(read.value.emby, read.value.jellyfin, secrets, []);
    const now = records.connections();
    if (
      pairs.length === 0 ||
      records.setting('folders').length > 0 ||
      !isDeepStrictEqual([now.jellyfin, now.emby], [jellyfin, emby])
    )
      return;
    records.change((change) => {
      change.saveSetting('folders', pairs);
      savedLine(change, 'folders');
    });
  }

  // --- the answer ------------------------------------------------------------------------------

  async answer(): Promise<SettingsAnswer> {
    const { records, gate } = this.options;
    const status = await this.options.backup_status();
    const list = await gate.accounts('jellyfin');
    // From here on nothing waits: everything below is of one moment.
    const view = records.view();
    const { discord: discordRead, emby: embyRead, jellyfin: jellyfinRead } = view.readings;
    const jellyfin = records.setting('jellyfin');
    const emby = records.setting('emby');
    const discord = records.setting('discord');
    const plans = records.setting('plans');
    const switches = records.setting('switches');
    const backups = records.setting('backups');
    const first_start = records.setting('first_start');
    const templates = list.whole
      ? list.accounts
          .filter((account) => account.usable_as_template)
          .map(({ account_id, name }) => ({ id: account_id, name }))
      : [];

    const facts: SetupFact[] = [];
    for (const which of SWITCHES)
      if (!switches[which].ever_on) facts.push({ code: 'first_time', switch: which });
    if (discord.on && discordRead?.code === 'role_missing')
      facts.push({ code: 'role_missing', role_ids: roleMissing().facts.role_ids });
    if (jellyfin.state === 'connected' && jellyfinRead?.code === 'wrong_server')
      facts.push({ code: 'wrong_server', server: 'jellyfin' });
    if (emby.state === 'connected' && embyRead?.code === 'wrong_server')
      facts.push({ code: 'wrong_server', server: 'emby' });
    // Never filled in with the internal address: the login message then says that none is set (G).
    if (jellyfin.public_url === null) facts.push({ code: 'no_public_address' });
    if (jellyfin.template_id === null) facts.push({ code: 'no_template' });
    else if (
      view.settings.jellyfin.template_id === null ||
      (list.whole && !templates.some(({ id }) => sameId(id, jellyfin.template_id)))
    )
      facts.push({ code: 'template_unusable' });
    if (first_start.code === 'connections_carried') {
      if (first_start.server_id_disagreed) facts.push({ code: 'server_id_disagreed' });
      if (first_start.emby_was_cleared) facts.push({ code: 'emby_was_cleared' });
    }

    // Every field by name: a saved connection is never spread into an answer.
    return {
      jellyfin: {
        seen: seenOfSetting('jellyfin', jellyfin),
        status: serviceStatus('jellyfin', jellyfin.state === 'connected', jellyfinRead),
        url: jellyfin.url,
        key_is_set: jellyfin.key !== null,
        server_id: jellyfin.server_id,
        public_url: jellyfin.public_url,
        template_id: jellyfin.template_id,
        templates,
      },
      emby: {
        seen: seenOfSetting('emby', emby),
        status: serviceStatus('emby', emby.state === 'connected', embyRead),
        url: emby.url,
        key_is_set: emby.key !== null,
        server_id: emby.server_id,
      },
      discord: {
        seen: seenOfSetting('discord', discord),
        status: serviceStatus(
          'discord',
          discord.on && discord.token !== null && discord.server_id !== null,
          discordRead,
        ),
        on: discord.on,
        token_is_set: discord.token !== null,
        application_id: discord.application_id,
        server_id: discord.server_id,
      },
      plans: {
        ...plans,
        seen: seenOfSetting('plans', plans),
        people_above: peopleAbove(view),
        required_roles: plans.required_role_ids.map((id) => ({
          id,
          name: this.options.role_name(id),
        })),
      },
      switches: {
        ...switches,
        seen: seenOfSetting('switches', switches),
        refused: {
          make: this.switchRefusal(view, 'make'),
          turn_off: this.switchRefusal(view, 'turn_off'),
        },
      },
      backups: { ...backups, seen: seenOfSetting('backups', backups), status },
      folders: records.setting('folders'),
      first_start,
      facts,
    };
  }

  /** Waits for what goes on after the answers, so that the app can close behind it. */
  async settled(): Promise<void> {
    while (this.following.size > 0) await Promise.all(this.following);
  }

  // --- helpers ---------------------------------------------------------------------------------

  private changed(name: SeenSetting) {
    const now = seenOfSetting(name, this.options.records.setting(name));
    return no(refuse('changed', { seen: now, account: null, is_on: null }));
  }

  /** Demo mode saves nothing but the two switches, and a page that is out of date changes nothing (E). */
  private refused(name: SeenSetting, body: { readonly seen: string }) {
    if (this.options.demo) return no(refuse('demo'));
    const now = seenOfSetting(name, this.options.records.setting(name));
    return body.seen === now ? null : this.changed(name);
  }

  /** Compares `seen` once more, and writes with the history line in one transaction. */
  private save(
    name: SeenSetting,
    body: { readonly seen: string },
    write: (change: RecordsChange) => void,
  ): Saved {
    return this.options.records.change((change): Saved => {
      if (seenOfSetting(name, change.setting(name)) !== body.seen) return this.changed(name);
      write(change);
      savedLine(change, name);
      return DONE;
    });
  }

  private readAgain(service: Service): void {
    // `async`, so that one that throws at once is caught as well.
    this.follow(async () => this.options.run_reading(service));
  }

  /**
   * Starts now, and only `settled` waits for it. The save is committed, so a failure is not its
   * answer. Why a server cannot be read is on its reading.
   */
  private follow(work: () => Promise<unknown>): void {
    const going = work()
      .catch(() => {})
      .then(() => void this.following.delete(going));
    this.following.add(going);
  }
}

// --- rules without state -----------------------------------------------------------------------

/**
 * A plan's number changes nobody's access (F). What the old number or the new one covers leaves the
 * list of an old decrease in the same commit. So lowering a raised number again brings nothing back,
 * nor does lowering one that covers an account since a lower slot was emptied, also with no reading
 * between. `plan_smaller` stays: the decrease was seen.
 */
function shortenDecreases(change: RecordsChange, next: PlanSettings): void {
  const { people, accounts, settings } = change.view();
  const before = new Map(settings.plans.plans.map((plan) => [plan.id, plan.slots]));
  const other_number = new Set(
    next.plans.filter((plan) => before.get(plan.id) !== plan.slots).map((plan) => plan.id),
  );
  for (const person of people) {
    const { id, discord_id, plan, plan_smaller_accounts: list } = person;
    if (discord_id === null || plan === null || !list || !other_number.has(plan)) continue;
    const until_now = stillUncovered(list, notCoveredBy(plan, id, accounts, settings.plans));
    const plan_smaller_accounts = stillUncovered(until_now, notCoveredBy(plan, id, accounts, next));
    if (plan_smaller_accounts.length < list.length)
      change.readPerson({ ...person, discord_id, plan_smaller_accounts });
  }
}

/** Jellyfin writes one account ID with and without dashes. */
const sameId = (one: string, other: string | null) =>
  other !== null && plainId(one) === plainId(other);

const savedLine = (change: RecordsChange, setting: SeenSetting | 'folders') =>
  change.addHistory({ person_id: null, code: 'settings_saved', facts: { setting } });

/**
 * Automatic work of this switch that has sent nothing is finished without having done anything (F).
 * DECISION: held and waiting work, as `PassedOverCode` says. Work that runs is the engine's: it
 * asks for the reason again before it sends.
 */
function passOver(change: RecordsChange, kind: Switch): void {
  for (const work of change.view().work) {
    if (work.by !== 'automatic' || work.kind !== kind) continue;
    if (work.state !== 'held' && work.state !== 'waiting') continue;
    if (change.steps(work.id).some((step) => step.sent_at !== null)) continue;
    change.endWork(work.id, { state: 'done', code: 'changed' });
    change.addHistory({
      person_id: work.person_id,
      code: 'work_ended',
      facts: { kind, state: 'done', code: 'changed' },
    });
  }
}

/**
 * Changing the Discord server or a chosen role asks for a new baseline "in the same save" (F). This
 * is the only thing this service writes to `readings`: it erases, and never writes a time of a
 * reading. The last reading can be a minute old, and going back to the old roles would make it fit
 * again, so its baseline and scope go here and not at the next reading. Of another server nothing
 * was ever read, so what was read of the old one goes too, `first_at` above all.
 */
function eraseBaseline(change: RecordsChange, other: 'server' | 'roles'): void {
  const { discord } = change.view().readings;
  if (!discord) return;
  const erased: Reading = { ...discord, scope: null, baseline_at: null, code: null };
  change.saveReading(
    other === 'roles' ? erased : { ...erased, started_at: null, finished_at: null, first_at: null },
  );
}

const rolesOf = ({ required_role_ids, plans }: PlanSettings): readonly DiscordId[] => [
  ...required_role_ids,
  ...plans.flatMap((plan) => (plan.role_id === null ? [] : [plan.role_id])),
];

/** Which roles mean what. Names, numbers and the order make no difference. */
const rolesSay = ({ required_role_ids, plans }: PlanSettings): string =>
  JSON.stringify([
    [...required_role_ids].sort(),
    plans.flatMap(({ id, role_id }) => (role_id === null ? [] : [`${role_id} ${id}`])).sort(),
  ]);

/** At least one plan, no ID or name twice, and no role with two meanings. */
function sound(settings: PlanSettings): boolean {
  const { plans } = settings;
  const once = (values: readonly string[]) => new Set(values).size === values.length;
  return (
    plans.length > 0 &&
    once(plans.map((plan) => plan.id.toLowerCase())) &&
    once(plans.map((plan) => nameKey(plan.name))) &&
    once(rolesOf(settings)) &&
    plans.every(
      ({ id, name }) =>
        /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) &&
        name === name.trim() &&
        !/\p{Cc}/u.test(name),
    )
  );
}

/**
 * How many people have more accounts than their plan allows (E, F).
 * DECISION: only people whose plan counts now. Who has lost it is the question `lost_plan`, and
 * free access covers every slot. Slots are counted as F does: also one whose account is off.
 */
const peopleAbove = ({ people, accounts, settings }: RecordsView): number =>
  people.filter(
    (person) =>
      person.keep === 'plan' &&
      person.qualifies &&
      slotsCovered(person, accounts, settings.plans).not_covered.length > 0,
  ).length;

/**
 * CONTRACT: a stored reading keeps only its code, so which role is missing is not known here. An
 * empty list says that; `Reading` would need the role IDs.
 */
const roleMissing = () => refuse('role_missing', { role_ids: [] });

function serviceStatus(
  service: Service,
  connected: boolean,
  reading: Reading | null,
): ServiceStatus {
  const last_read_at = reading?.finished_at ?? null;
  if (!connected) return { connected, last_read_at, refusal: null };
  const code = reading?.code ?? null;
  return { connected, last_read_at, refusal: code && readingRefusal(service, code) };
}

function readingRefusal(service: Service, code: ReadingCode): Refusal<ReadingCode> {
  switch (code) {
    case 'media_offline':
    case 'media_refused':
    case 'wrong_server':
      if (service === 'discord') return refuse('unexpected');
      if (code === 'media_offline') return refuse(code, { server: service });
      if (code === 'media_refused') return refuse(code, { server: service });
      return refuse(code, { server: service });
    case 'role_missing':
      return roleMissing();
    case 'discord_offline':
      return refuse(code);
    case 'discord_refused':
      return refuse(code);
    case 'unexpected':
      return refuse(code);
  }
}
