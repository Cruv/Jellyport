/**
 * Discord (decision G): reads the member list, one member and the roles, and sends two kinds of
 * private message. It never writes a role and never registers a command.
 */
import { MessageFlags, RateLimitError, RequestMethod, Routes } from 'discord.js';
import type {
  Delivery,
  DiscordConnection,
  DiscordReading,
  MakeDiscord,
  MemberReading,
  MessageTarget,
  Result,
} from '../contracts.js';
import type { DiscordId, Named, Secret, Time } from '../http/answers.js';
import type { ReadingCode } from '../http/codes.js';
import { isObject } from '../media.js';
import { refuse } from '../refuse.js';
import { parseRoleMember, readRoleRoster } from '../role-roster.js';
import { lookUpDiscord, shownName } from '../setup-discord.js';
import { DiscordLink } from './connection.js';
import {
  CountMisfit,
  DiscordFailure,
  failureCode,
  isMessageRefused,
  isUnknownMember,
  refusalOf,
  type FailureCode,
} from './failures.js';
import { isDiscordId } from './ids.js';
import { embyOffMessage, loginMessage } from './messages.js';

/** The whole member list, however many pages it has. */
const LIST_MS = 60_000;
const LOOK_UP_MS = 15_000;
/** After so many readings in a row whose count does not fit, the count is taken to be wrong. */
const MISFITS = 2;
/** At most one new connection for that reason in this time: Discord limits them for each day. */
const RECOUNT_MS = 30 * 60_000;
/** The longest wait that a rate limit can ask for. A wrong number must not silence the app. */
const HOLD_MS = 10 * 60_000;
/** The wait when Discord limits the rate but names no time, or one in the past. */
const HOLD_UNNAMED_MS = 5_000;

interface Wanted {
  readonly token: Secret;
  readonly server_id: DiscordId;
}

const now = (): Time => new Date().toISOString();

/** Null if there is nothing to connect to: switched off, or never set up. */
function wantedOf({ on, token, server_id }: DiscordConnection): Wanted | null {
  return on && token && server_id ? { token, server_id } : null;
}

/**
 * The chosen roles that do not exist, and those that do with their names. Fresh, because a chosen
 * role can be deleted or renamed at any time. Everything is decided by ID; a name is only shown.
 * DECISION: a role whose name cannot be shown is left out of the names, and spoils no reading.
 * DECISION: a chosen role that became an administrator's role still exists, so it is not missing.
 * The old app refused it here too; now only the look-up for Setup leaves such roles out.
 */
async function chosenRoles(link: DiscordLink, chosen: readonly DiscordId[], deadline: AbortSignal) {
  const rows = await link.request(RequestMethod.Get, Routes.guildRoles(link.server_id), {
    deadline,
  });
  if (!Array.isArray(rows) || !rows.every((row) => isObject(row) && isDiscordId(row.id)))
    throw new DiscordFailure('unexpected');
  const present = new Map<unknown, unknown>(rows.map((row) => [row.id, row.name]));
  // "Everyone" has the ID of the server and is never among a member's roles. As a chosen role it
  // would say that nobody qualifies.
  present.delete(link.server_id);
  const roles = chosen.flatMap((id): Named[] => {
    const name = shownName(present.get(id));
    return name === null ? [] : [{ id, name }];
  });
  return { missing: chosen.filter((id) => !present.has(id)), roles };
}

/** Every member, if all chosen roles exist before and after. Throws if the list is not whole. */
async function readList(link: DiscordLink, chosen: readonly DiscordId[]): Promise<DiscordReading> {
  const started_at = now();
  link.guild();
  const deadline = AbortSignal.timeout(LIST_MS);
  const without = (role_ids: readonly DiscordId[]): DiscordReading => ({
    state: 'role_missing',
    refusal: refuse('role_missing', { role_ids }),
  });
  const before = await chosenRoles(link, chosen, deadline);
  if (before.missing.length) return without(before.missing);
  const members = await readRoleRoster(
    () => link.guild().memberCount,
    (after, limit) =>
      link.request(RequestMethod.Get, Routes.guildMembers(link.server_id), {
        query: { after, limit: String(limit) },
        deadline,
      }),
  );
  // With a role that was deleted meanwhile, it would look as if everybody had lost it.
  const { missing, roles } = await chosenRoles(link, chosen, deadline);
  if (missing.length) return without(missing);
  link.guild();
  const { server_id } = link;
  return { state: 'whole', server_id, started_at, finished_at: now(), members, roles };
}

/** One member, by ID and past every cache. */
async function readOne(link: DiscordLink, id: DiscordId): Promise<MemberReading> {
  const read_at = now();
  if (!isDiscordId(id)) throw new DiscordFailure('unexpected');
  link.guild();
  let answer: unknown;
  try {
    answer = await link.request(RequestMethod.Get, Routes.guildMember(link.server_id, id));
  } catch (error) {
    if (!isUnknownMember(error)) throw error;
    link.guild();
    return { state: 'not_a_member', read_at };
  }
  const { id: answered, member } = parseRoleMember(answer);
  if (answered !== id) throw new DiscordFailure('unexpected');
  link.guild();
  return member ? { state: 'member', member, read_at } : { state: 'bot', read_at };
}

/**
 * How long Discord wants no more messages. A limit belongs to one route: that of one member's
 * channel, or the one that opens channels, which every message needs. A global one is for all.
 */
class Holds {
  private readonly until = new Map<DiscordId | 'all', number>();

  check(id: DiscordId) {
    const at = performance.now();
    for (const [key, until] of this.until) if (until <= at) this.until.delete(key);
    if (this.until.has('all') || this.until.has(id)) throw new DiscordFailure('discord_offline');
  }

  add(key: DiscordId | 'all', { retryAfter }: RateLimitError) {
    // The library gives 0 when Discord names no time. One that is no number counts as the longest.
    const named = retryAfter <= 0 ? HOLD_UNNAMED_MS : retryAfter;
    const wait = Number.isFinite(named) ? Math.min(named, HOLD_MS) : HOLD_MS;
    this.until.set(key, Math.max(this.until.get(key) ?? 0, performance.now() + wait));
  }
}

/** The private channel with exactly this member. Opening it sends nothing. */
async function privateChannel(link: DiscordLink, id: DiscordId): Promise<DiscordId> {
  const channel = await link.request(RequestMethod.Post, Routes.userChannels(), {
    body: { recipient_id: id },
  });
  const recipients = isObject(channel) ? channel.recipients : null;
  if (
    !isObject(channel) ||
    !isDiscordId(channel.id) ||
    !Array.isArray(recipients) ||
    recipients.length !== 1 ||
    recipients[0]?.id !== id
  )
    throw new DiscordFailure('unexpected');
  return channel.id;
}

const refused: Delivery = { state: 'refused', refusal: refuse('message_refused') };
const unknown: Delivery = { state: 'unknown', refusal: refuse('result_unknown') };
const notSent = (error: unknown): Delivery => ({
  state: 'not_sent',
  refusal: refusalOf(failureCode(error)),
});

/**
 * Sends one message once. Until the last request it is certain that nothing was sent, so every
 * failure before it is `not_sent`. After it only a clear answer counts, and the rest is unknown.
 */
async function deliver(
  link: DiscordLink,
  id: DiscordId,
  content: string,
  holds: Holds,
): Promise<Delivery> {
  let channel: DiscordId;
  try {
    holds.check(id);
    const { state } = await readOne(link, id);
    if (state !== 'member') return { state: 'not_sent', refusal: refuse('not_a_member') };
    channel = await privateChannel(link, id);
    link.guild();
  } catch (error) {
    if (error instanceof RateLimitError) holds.add('all', error);
    return isMessageRefused(error) ? refused : notSent(error);
  }
  try {
    const answer = await link.request(RequestMethod.Post, Routes.channelMessages(channel), {
      body: { content, allowed_mentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds },
    });
    if (!isObject(answer) || !isDiscordId(answer.id) || answer.channel_id !== channel)
      return unknown;
    return { state: 'done', value: { message_id: answer.id } };
  } catch (error) {
    if (isMessageRefused(error)) return refused;
    // DECISION: the rate limit is a clear answer that nothing was sent, unlike any other
    // unexpected 4xx. The message was held back here, or Discord turned it away unread.
    if (error instanceof RateLimitError) {
      holds.add(error.global ? 'all' : id, error);
      return notSent(error);
    }
    return unknown;
  }
}

export const makeDiscord: MakeDiscord = ({ observe_only }) => {
  const listeners: (() => void)[] = [];
  const closing = new AbortController();
  let wanted: Wanted | null = null;
  let link: DiscordLink | null = null;
  /** Connections are made and closed one after the other. */
  let turn: Promise<unknown> = Promise.resolve();
  let misfits = 0;
  let recounted_at: number | null = null;
  const holds = new Holds();
  /** Messages go one after the other, so that a rate limit is known before the next one goes. */
  let sending: Promise<unknown> = Promise.resolve();

  function changed() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A listener that fails must not take the connection with it.
      }
    }
  }

  function inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = turn.then(run);
    turn = result.catch(() => {});
    return result;
  }

  /** Connects to `target` unless that is done already, or something else is wanted by now. */
  const reach = (target: Wanted | null) =>
    inTurn(async (): Promise<FailureCode | null> => {
      if (link && (link.closed || target !== wanted || !target)) {
        await link.close(target ? 'discord_offline' : 'not_connected');
        link = null;
      }
      if (target !== wanted) return 'discord_offline';
      if (!target) return null;
      try {
        if (!link) {
          misfits = 0;
          link = new DiscordLink({ ...target, clear_command: !observe_only, changed });
          await link.open();
        }
        link.guild();
        return null;
      } catch (error) {
        return failureCode(error);
      }
    });

  /**
   * The library counts members up and down with events, and takes a new count only with a new
   * session. So one lost event would spoil every reading from then on. The next reading connects
   * again. The messages asked for so far go first: closing would leave the one on its way unknown.
   */
  function countAgain() {
    const at = performance.now();
    if (recounted_at !== null && at - recounted_at < RECOUNT_MS) return;
    recounted_at = at;
    const wrong = link;
    void sending.then(() => wrong?.close('discord_offline'));
  }

  function current(): DiscordLink {
    if (!wanted) throw new DiscordFailure('not_connected');
    if (!link) throw new DiscordFailure('discord_offline');
    return link;
  }

  async function send(target: MessageTarget, content: () => string): Promise<Delivery> {
    if (observe_only) return { state: 'not_sent', refusal: refuse('observe_only') };
    const result = sending.then(async () => {
      try {
        return await deliver(current(), target.discord_id, content(), holds);
      } catch (error) {
        return notSent(error);
      }
    });
    sending = result;
    return result;
  }

  return {
    async apply(connection): Promise<Result<void, ReadingCode>> {
      const next = closing.signal.aborted ? null : wantedOf(connection);
      if (next?.token !== wanted?.token || next?.server_id !== wanted?.server_id) {
        wanted = next;
        // At once, not in turn: what waits on the old connection ends now.
        void link?.close(next ? 'discord_offline' : 'not_connected');
      }
      const code = await reach(wanted);
      // `not_connected` is no reading code. Discord was switched off while this waited.
      const refusal = code && refusalOf(code);
      if (!refusal || refusal.code === 'not_connected') return { ok: true, value: undefined };
      return { ok: false, refusal };
    },

    async readMembers(chosen_roles): Promise<DiscordReading> {
      try {
        // DECISION: a connection that failed, or that Discord ended, is made again by the next
        // reading. No timer of this module does it, and the owner need not save Setup again.
        if (wanted && (!link || link.closed)) await reach(wanted);
        const reading = await readList(current(), chosen_roles);
        misfits = 0;
        return reading;
      } catch (error) {
        misfits = error instanceof CountMisfit ? misfits + 1 : 0;
        if (misfits >= MISFITS) countAgain();
        return { state: 'partial', refusal: refusalOf(failureCode(error)) };
      }
    },

    async readMember(id): Promise<MemberReading> {
      try {
        return await readOne(current(), id);
      } catch (error) {
        return { state: 'not_known', refusal: refusalOf(failureCode(error)) };
      }
    },

    sendLogin: (step, login, public_url) =>
      send(step.target, () => {
        // The login of another account, which must not reach this member.
        if (login.name !== step.target.account.name) throw new DiscordFailure('unexpected');
        return loginMessage(login, public_url);
      }),

    sendEmbyOff: (step, public_url) =>
      send(step.target, () => embyOffMessage(step.target.account.name, public_url)),

    lookUp: (token, server_id) =>
      lookUpDiscord(
        token,
        server_id,
        AbortSignal.any([closing.signal, AbortSignal.timeout(LOOK_UP_MS)]),
      ),

    onChange(listener) {
      listeners.push(listener);
    },

    async close() {
      closing.abort();
      listeners.length = 0;
      wanted = null;
      void link?.close('not_connected');
      await reach(null);
    },
  };
};
