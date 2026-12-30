/**
 * Reads what a request brought (decision E of docs/rewrite/design/04-architecture.md). A field that
 * is missing, unknown or of the wrong type ends the request with `bad_request`, which never repeats
 * what was sent.
 *
 * This file is the one home of two casts (section 5): a typed password, key or token becomes a
 * secret here, and an ID in an address or a body becomes one of our IDs, or an outside ID where
 * decision E allows one. An ID that was read is only well formed. Whether it exists, and on which
 * server the account is, the route asks the records.
 */
import type {
  AccountId,
  DiscordId,
  HistoryId,
  PersonId,
  PlainText,
  PlanId,
  Secret,
  Seen,
  ServerAccountId,
  ServerId,
  Slot,
  WorkId,
} from './answers.js';
import { normalizeJellyfinUrl } from '../jellyfin-auth.js';
import { refuse } from '../refuse.js';
import { Refused } from './errors.js';

/** Gives the value its type, or ends the request. */
export type Reader<T> = (value: unknown) => T;
type Readers = Readonly<Record<string, Reader<unknown>>>;
type ReadBy<R extends Readers> = {
  readonly [K in keyof R]: R[K] extends Reader<infer T> ? T : never;
};

function bad(): never {
  throw new Refused(refuse('bad_request'));
}

function read<R extends Readers>(value: unknown, readers: R, left_out: 'refused' | 'null') {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) bad();
  const given = new Map<string, unknown>(Object.entries(value));
  const result = Object.entries(readers).map(([name, reader]) => {
    if (!given.has(name)) return left_out === 'null' ? [name, null] : bad();
    const field = reader(given.get(name));
    given.delete(name);
    return [name, field];
  });
  if (given.size > 0) bad();
  return Object.fromEntries(result);
}

/** A body, or an object in one: exactly these fields. */
export function fields<R extends Readers>(value: unknown, readers: R): ReadBy<R> {
  return read(value, readers, 'refused');
}

/** The same as a reader, for an object inside a body. */
export function object<R extends Readers>(readers: R): Reader<ReadBy<R>> {
  return (value) => fields(value, readers);
}

/** What stands after the `?`. One that is left out is null. */
export function query<R extends Readers>(
  value: unknown,
  readers: R,
): { readonly [K in keyof ReadBy<R>]: ReadBy<R>[K] | null } {
  return read(value, readers, 'null');
}

export function text(most: number): Reader<PlainText> {
  return (value) =>
    typeof value === 'string' && value.length > 0 && value.length <= most ? value : bad();
}

/** A typed password, key or token. */
export function secret(most: number): Reader<Secret> {
  return (value) => text(most)(value) as string as Secret;
}

export const flag: Reader<boolean> = (value) => (typeof value === 'boolean' ? value : bad());

export function whole(least: number, most: number): Reader<number> {
  return (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= least && value <= most
      ? value
      : bad();
}

export function oneOf<const T extends string | number>(choices: readonly T[]): Reader<T> {
  return (value) => choices.find((choice) => choice === value) ?? bad();
}

export function nullable<T>(reader: Reader<T>): Reader<T | null> {
  return (value) => (value === null ? null : reader(value));
}

export function list<T>(reader: Reader<T>, most: number): Reader<readonly T[]> {
  return (value) => (Array.isArray(value) && value.length <= most ? value.map(reader) : bad());
}

/** For a body or a field that has one of two shapes. */
export function either<A, B>(first: Reader<A>, second: Reader<B>): Reader<A | B> {
  return (value) => {
    try {
      return first(value);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return second(value);
    }
  };
}

/** An HTTP(S) address without credentials, query or fragment. Slashes at its end are left out. */
export const address: Reader<PlainText> = (value) => {
  const given = text(2048)(value);
  try {
    return normalizeJellyfinUrl(given);
  } catch {
    return bad();
  }
};

// --- IDs -------------------------------------------------------------------------------------

const id = whole(1, Number.MAX_SAFE_INTEGER);
export const personId: Reader<PersonId> = (value) => id(value) as PersonId;
export const workId: Reader<WorkId> = (value) => id(value) as WorkId;
export const historyId: Reader<HistoryId> = (value) => id(value) as HistoryId;
/** The records say on which server the account is; the route must refuse one on the other server. */
export const accountId: Reader<AccountId> = (value) => id(value) as AccountId;
export const embyAccountId: Reader<AccountId<'emby'>> = (value) => id(value) as AccountId<'emby'>;
export const jellyfinAccountId: Reader<AccountId<'jellyfin'>> = (value) =>
  id(value) as AccountId<'jellyfin'>;

/** One of our IDs written as text, after the `?`. */
export function written<T>(reader: Reader<T>): Reader<T> {
  return (value) =>
    typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) ? reader(Number(value)) : bad();
}

/** The `:id` of an address. One that cannot be an ID names nothing, so it is `not_found`. */
export function pathId<T>(params: unknown, reader: Reader<T>): T {
  try {
    return fields(params, { id: written(reader) }).id as T;
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    throw new Refused(refuse('not_found'));
  }
}

function matching(pattern: RegExp): Reader<string> {
  return (value) => (typeof value === 'string' && pattern.test(value) ? value : bad());
}
const outside = matching(/^[^\u0000-\u001f\u007f]{1,256}$/);
/** `template_id`: Jellyfin's own ID of an account, the one exception in decision E. */
export const templateId: Reader<ServerAccountId<'jellyfin'>> = (value) =>
  outside(value) as ServerAccountId<'jellyfin'>;
/** The old server ID that confirms "forget". */
export const embyServerId: Reader<ServerId<'emby'>> = (value) => outside(value) as ServerId<'emby'>;
const discord = matching(/^\d{5,22}$/);
export const discordId: Reader<DiscordId> = (value) => discord(value) as DiscordId;
export const planId: Reader<PlanId> = (value) => text(128)(value) as PlanId;

export const slot: Reader<Slot> = oneOf([1, 2, 3]);
/** The value the screen was given. `server/people/seen.ts` alone makes one. */
export const seen: Reader<Seen> = (value) => text(128)(value) as Seen;
