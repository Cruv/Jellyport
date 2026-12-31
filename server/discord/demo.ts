/**
 * The Discord of a demo (decision J of docs/rewrite/design/04-architecture.md). It answers like the
 * real one in `index.ts`, failures included, from the invented people of `server/demo.ts` and a few
 * of its own. Nothing here can reach anything: no import of this file, nor of what it imports, opens
 * a connection or knows `discord.js`. A message that is "sent" is dropped, and its ID is invented.
 *
 * `tests-ts/demo-discord.test.ts` compares every answer with that of the real one.
 *
 * DECISION: what happens over time. Nobody ever loses a role or leaves, so nothing is turned off by
 * itself while the owner looks. Two things happen, and each follows from something that he did:
 *
 * - Once switch 1 is on and "Whose account?" is empty, four new members who pay join together, at the
 *   next reading of the members. They are more than automation makes accounts for in a day, so the
 *   pause can be seen. They stay when he turns the switch off again, and never join if it stays off.
 * - Once somebody was told that Emby is off, a night has passed at the next reading of the members,
 *   and the last copy finds its newer file. A restart counts as a night too.
 *
 * From 3.3. For `server/main.ts`.
 */
import { createHash } from 'node:crypto';
import type {
  Delivery,
  Discord,
  DiscordConnection,
  DiscordMember,
  DiscordReading,
  MakeDiscord,
  MemberReading,
  MessageTarget,
  RecordsView,
  Result,
} from '../contracts.js';
import {
  DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE,
  renderCredentialMessage,
} from '../credential-message.js';
// Types only: `server/demo.ts` knows the client that signs in at Jellyfin.
import type { DemoServers, PretendPerson, PretendRole } from '../demo.js';
import type { DiscordFound, DiscordId, PlainText, Time } from '../http/answers.js';
import { refuse } from '../refuse.js';
import { isDiscordId } from './ids.js';

const DAY_MS = 24 * 60 * 60_000;

/**
 * The same words always give the same ID. A real one holds the time at which it was made, and these
 * are of the year 2150 or later, so none of them is anybody's.
 */
function pretendDiscordId(...words: readonly string[]): DiscordId {
  const hash = createHash('sha256')
    .update(['demo', ...words].join('\0'))
    .digest();
  const id = String(18_000_000_000_000_000_000n + (hash.readBigUInt64BE() % 10n ** 17n));
  if (!isDiscordId(id)) throw new Error('Not an ID of Discord.');
  return id;
}

/** What a new demo saves as its connection. The token is no token. */
export const DEMO_DISCORD = {
  token: 'demo-discord-token',
  application_id: pretendDiscordId('application'),
  server_id: pretendDiscordId('server'),
  /** Wherever Discord would name the server. */
  server_name: 'Demo, not a real server',
} as const;
export const demoRole = (role: PretendRole): DiscordId => pretendDiscordId('role', role);

// --- the members that only this Discord has -----------------------------------------------------

const payer = (username: string): PretendPerson => ({
  username,
  nickname: null,
  display_name: null,
  in_server: true,
  joined_days_ago: 90,
  roles: ['sloop', 'verified', 'tos'],
  refuses_messages: false,
  emby: [],
  jellyfin: [],
});
/** Has watched on Emby only what Jellyfin does not have. */
const NOT_THERE = 'odd_reel';
/** Discord answers nothing about this one, so making their accounts waits. */
const SILENT = 'fog_bank';
/** Whether a message reached this one is never known. */
const UNCLEAR = 'lost_echo';
/** Is in the first reading of a new demo and not in the next one. */
const LEAVES = 'gone_ashore';

/** Members of the demo besides those of `pretendPeople`, each for a failure. */
export const MORE_MEMBERS: readonly PretendPerson[] = [
  payer(NOT_THERE),
  payer(SILENT),
  payer(UNCLEAR),
  // The name of the administrator of the pretend Jellyfin, so it is taken.
  payer('admin'),
];
/** They join together, later. More than `MOST_IN_A_DAY` of `server/automation.ts`. */
const NEWCOMERS = ['paper_crane', 'rope_ladder', 'salt_lamp', 'tin_whistle'].map(payer);

// --- the pretend Discord --------------------------------------------------------------------------

export interface DemoCommunity {
  readonly people: readonly PretendPerson[];
  /** `PRETEND_ROLES`. */
  readonly roles: Readonly<Record<PretendRole, string>>;
  /** Who was in the records at the start, and since when they are in the server. Empty: a new demo. */
  readonly known: ReadonlyMap<DiscordId | null, Time | null>;
  /** Whether switch 1 is on and every account in "Whose account?" has its answer. */
  readonly joining: () => boolean;
  /** The night after somebody was told that Emby is off. */
  readonly night: () => void;
}

const now = (): Time => new Date().toISOString();

/** The rules of `messages.ts` for an address that goes into a message. */
function isWritable(public_url: PlainText | null): boolean {
  if (!public_url) return true;
  const url = URL.canParse(public_url) ? new URL(public_url) : null;
  return (
    !!url &&
    /^https?:\/\//i.test(public_url) &&
    !url.username &&
    !url.password &&
    public_url.length <= 1000 &&
    !/[\s<>\p{C}]/u.test(public_url)
  );
}

export function makeDemoDiscord(community: DemoCommunity): MakeDiscord {
  const idOf = ({ username }: PretendPerson) => pretendDiscordId('member', username);
  const roles = (Object.keys(community.roles) as PretendRole[]).map((role) => ({
    id: demoRole(role),
    name: community.roles[role],
  }));
  /** When each was first counted from, so that nobody's date moves while the demo runs. */
  const began = Date.now();

  return ({ observe_only }): Discord => {
    const listeners: (() => void)[] = [];
    let closed = false;
    let wanted: Pick<DiscordConnection, 'token' | 'server_id'> | null = null;
    let readings = 0;
    let messages = 0;
    let night_is_due = false;
    /** When the newcomers joined. */
    let joined_at = community.known.get(idOf(NEWCOMERS[0]!)) ?? null;

    const tell = () => {
      for (const listener of listeners)
        try {
          listener();
        } catch {
          // As the real one: a listener that fails takes nothing with it.
        }
    };
    /** Why nothing can be asked, or null. */
    const broken = () => {
      if (!wanted) return refuse('not_connected', { service: 'discord' });
      const { token, server_id } = wanted;
      const fits = token === DEMO_DISCORD.token && server_id === DEMO_DISCORD.server_id;
      return fits ? null : refuse('discord_refused');
    };
    const members = () => [
      ...community.people.filter(({ in_server }) => in_server),
      ...(joined_at ? NEWCOMERS : []),
    ];
    const asMember = (person: PretendPerson): DiscordMember => {
      const discord_id = idOf(person);
      const days_ago = new Date(began - person.joined_days_ago * DAY_MS).toISOString();
      return {
        discord_id,
        name: person.username,
        nickname: person.nickname,
        display_name: person.display_name,
        joined_at:
          community.known.get(discord_id) ??
          (NEWCOMERS.includes(person) ? joined_at : null) ??
          days_ago,
        roles: person.roles.map(demoRole),
      };
    };

    function one(id: DiscordId): MemberReading {
      const read_at = now();
      const refusal = wanted && !isDiscordId(id) ? refuse('unexpected') : broken();
      if (refusal) return { state: 'not_known', refusal };
      if (id === DEMO_DISCORD.application_id) return { state: 'bot', read_at };
      const person = members().find((each) => idOf(each) === id);
      if (!person) return { state: 'not_a_member', read_at };
      if (person.username === SILENT)
        return { state: 'not_known', refusal: refuse('discord_offline') };
      return { state: 'member', member: asMember(person), read_at };
    }

    /** `is_writable` is asked only once there is a connection, like the text of a real message. */
    function send({ discord_id }: MessageTarget, is_writable: () => boolean): Delivery {
      if (observe_only) return { state: 'not_sent', refusal: refuse('observe_only') };
      if (wanted && !is_writable()) return { state: 'not_sent', refusal: refuse('unexpected') };
      const reading = one(discord_id);
      if (reading.state === 'not_known') return { state: 'not_sent', refusal: reading.refusal };
      if (reading.state !== 'member') return { state: 'not_sent', refusal: refuse('not_a_member') };
      const person = members().find((each) => idOf(each) === discord_id)!;
      if (person.refuses_messages) return { state: 'refused', refusal: refuse('message_refused') };
      if (person.username === UNCLEAR)
        return { state: 'unknown', refusal: refuse('result_unknown') };
      const message_id = pretendDiscordId('message', now(), String(++messages));
      return { state: 'done', value: { message_id } };
    }

    return {
      async apply({ on, token, server_id }): Promise<Result<void, 'discord_refused'>> {
        const next = !closed && on && token && server_id ? { token, server_id } : null;
        const is_new = next?.token !== wanted?.token || next?.server_id !== wanted?.server_id;
        wanted = next;
        if (next && broken()) return { ok: false, refusal: refuse('discord_refused') };
        if (next && is_new) tell();
        return { ok: true, value: undefined };
      },

      async readMembers(chosen_roles): Promise<DiscordReading> {
        const started_at = now();
        const refusal = broken();
        if (refusal) return { state: 'partial', refusal };
        const role_ids = chosen_roles.filter((id) => !roles.some((role) => role.id === id));
        if (role_ids.length)
          return { state: 'role_missing', refusal: refuse('role_missing', { role_ids }) };
        if (night_is_due) community.night();
        night_is_due = false;
        if (!joined_at && community.joining()) {
          joined_at = now();
          // Discord says so when somebody joins. Automation then looks a few seconds later.
          tell();
        }
        const is_first = ++readings === 1 && community.known.size === 0;
        const leaver = community.people.filter(({ username }) => is_first && username === LEAVES);
        return {
          state: 'whole',
          server_id: DEMO_DISCORD.server_id,
          started_at,
          finished_at: now(),
          members: [...members(), ...leaver].map(asMember),
          // In the order in which they were asked for, as from the real one.
          roles: chosen_roles.flatMap((id) => roles.filter((role) => role.id === id)),
        };
      },

      readMember: async (id) => one(id),

      async sendLogin({ target }, login, public_url) {
        return send(target, () => {
          if (login.name !== target.account.name || !isWritable(public_url)) return false;
          try {
            const server_url = public_url ?? '-';
            const values = { username: login.name, password: login.password, server_url };
            renderCredentialMessage(DEFAULT_CREDENTIAL_MESSAGE_TEMPLATE, values);
            return true;
          } catch {
            return false;
          }
        });
      },

      async sendEmbyOff({ target }, public_url) {
        const { name } = target.account;
        const delivery = send(
          target,
          () => !!name && !/\p{C}/u.test(name) && isWritable(public_url),
        );
        // Also when it did not arrive: Emby is off all the same.
        if (delivery.state !== 'not_sent') night_is_due = true;
        return delivery;
      },

      async lookUp(
        token,
        server_id,
      ): Promise<Result<DiscordFound, 'discord_refused' | 'discord_offline'>> {
        const { application_id, server_id: own, server_name } = DEMO_DISCORD;
        // What cannot be asked is refused without asking, and after `close` nobody can be asked.
        const is_asked =
          /^[A-Za-z0-9._-]{1,4096}$/.test(token) && (server_id === null || isDiscordId(server_id));
        if (is_asked && closed) return { ok: false, refusal: refuse('discord_offline') };
        if (token !== DEMO_DISCORD.token || (server_id !== null && server_id !== own))
          return { ok: false, refusal: refuse('discord_refused') };
        const by_name = [...roles].sort((a, b) => a.name.localeCompare(b.name));
        const servers = [{ id: own, name: server_name }];
        return { ok: true, value: { application_id, servers, roles: server_id ? by_name : [] } };
      },

      onChange(listener) {
        listeners.push(listener);
      },

      async close() {
        closed = true;
        wanted = null;
        listeners.length = 0;
      },
    };
  };
}

// --- the pretend servers of a demo that starts ------------------------------------------------------

type Servers = Pick<DemoServers, 'emby' | 'jellyfin' | 'template_id' | 'nextNight'>;

/** The accounts of `MORE_MEMBERS`, at every start and before anything else is added. */
export function addMoreAccounts({ emby, jellyfin }: Servers): void {
  const account = emby.add({ name: NOT_THERE });
  const names = new Set(jellyfin.titles.map((title) => title.Name));
  for (const title of emby.titles)
    if (!names.has(title.Name)) account.marks.set(title.Id, { Played: true, PlayCount: 1 });
}

/**
 * The pretend servers stay in memory and begin anew with every start. This brings back what was done
 * to them, from the records: the accounts that were made, who is on, and what was copied.
 *
 * DECISION: from the records and not from a file of its own, so a demo leaves nothing in its folder
 * that a real start does not. What the records do not hold is lost: the password of an account that
 * was made, and marks that somebody would have changed on a server.
 */
export function bringBack(
  servers: Servers,
  { accounts, work }: Pick<RecordsView, 'accounts' | 'work'>,
): void {
  const { emby, jellyfin, template_id } = servers;
  for (const { server, account_id, name, is_on, copied_from } of accounts) {
    const on = servers[server];
    if (!on.accounts.has(account_id)) {
      const made = on.add({ name });
      on.accounts.delete(made.id);
      const { policy, configuration, layout } = structuredClone(jellyfin.get(template_id));
      on.accounts.set(account_id, { ...made, id: account_id, policy, configuration, layout });
    }
    const account = on.get(account_id);
    account.policy = { ...account.policy, IsDisabled: !is_on };
    const from = copied_from && emby.accounts.get(copied_from.account_id);
    if (!from) continue;
    for (const title of emby.titles) {
      const marks = from.marks.get(title.Id);
      const same = jellyfin.titles.filter(
        ({ Name, Type }) => Name === title.Name && Type === title.Type,
      );
      if (marks && same.length === 1)
        account.marks.set(same[0]!.Id, { ...marks, ...account.marks.get(same[0]!.Id) });
    }
  }
  // A last copy that waited has its newer file now. The nights are counted anew, so this goes past
  // every file that the copy knew.
  const waiting = work.filter(({ finished_at }) => !finished_at);
  const known = waiting.map(({ facts }) => facts.next_file && facts.next_file.known.length + 1);
  for (let night = Math.max(0, ...known.map(Number)); night > 0; night--) servers.nextNight();
}
