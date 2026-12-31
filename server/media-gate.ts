/**
 * The media gate (1, D, 4.1 of docs/rewrite/design/04-architecture.md): the only code that can
 * change anything on Emby or Jellyfin. No client leaves this file. Every write reads its target
 * again first, on the server it was committed for, and refuses a protected or a changed one.
 *
 * It returns codes and facts. A thrown error means that the caller is wrong, never that a server
 * said no: one exception is the write of a mark, which has no other way to refuse.
 */
import { createHash } from 'node:crypto';
import type {
  AccountList,
  AccountOutcome,
  Connected,
  Fingerprint,
  GateCode,
  GateRefused,
  Login,
  MakeOutcome,
  MarksToAdd,
  MediaGate,
  NameFree,
  PlannedSwitch,
  PlannedTemplate,
  ReadAccount,
  RecordsRead,
  Result,
  Settled,
  StepKey,
  StepRef,
  StepTargets,
  Target,
  TransferClient,
  TransferReader,
} from './contracts.js';
import type {
  MediaServer,
  NoFacts,
  PlainText,
  Refusal,
  Secret,
  ServerAccountId,
  ServerId,
  Slot,
  Time,
} from './http/answers.js';
import type { SharedCode, WorkCode } from './http/codes.js';
import { MediaError } from './errors.js';
import { nameKey } from './identity.js';
import { plainId, validName } from './names.js';
import type { MediaWorkload } from './media-workload.js';
import {
  isObject,
  MediaClient,
  type ClientFactory,
  type FetchTransport,
  type JsonObject,
  type MediaAPI,
  type MediaUser,
} from './media.js';
import { isRead, ObserveOnlyError, readOnlyClient, readOnlyTransport } from './observe.js';
import { refuse } from './refuse.js';

export interface MediaGateOptions {
  readonly records: Pick<RecordsRead, 'setting' | 'stepLogin'>;
  /** From `server/main.ts` (J). No default. */
  readonly observe_only: boolean;
  /** The one governor of Emby reads (4.1, 11). */
  readonly workload: MediaWorkload;
  /** The pretend servers of the demo. Null: the real client. */
  readonly client_factory: ClientFactory | null;
  /** For tests. */
  readonly now?: () => number;
  readonly timeout_ms?: number;
}

/** A committed step was used twice (4.1, 6). Thrown, so that nobody puts the step back. */
export class StepSentTwiceError extends Error {
  constructor() {
    super('This step was already sent.');
    this.name = 'StepSentTwiceError';
  }
}

/** A mark was not sent, because the client for a copy refuses. The message holds the code only. */
export class MarkRefusedError extends Error implements GateRefused {
  constructor(readonly refusal: Refusal<WorkCode>) {
    super(refusal.code);
    this.name = 'MarkRefusedError';
  }
}

/**
 * Stops a mark at the last moment, inside the carried client. That client lets only a `MediaError`
 * through as it is, so the reason travels in one, and the narrow client throws the reason itself.
 */
class StoppedMark extends MediaError {
  constructor(readonly why: Error) {
    super('Nothing was sent.');
  }
}

/**
 * A name is absent only in two lists this far apart. Nothing is called "not done" sooner than this
 * long after sending: a request that waited inside the server may still take effect (D).
 */
const BETWEEN_LISTS_MS = 60_000;
const AFTER_SENDING_MS = 5 * 60_000;
/** The public information of a server is a few hundred bytes. */
const PUBLIC_INFO_BYTES = 64 * 1024;
/** Marks between two checks of the account (4.1, 7). */
const MARKS_PER_CHECK = 100;

// --- small helpers ---------------------------------------------------------------------------

type ListCode = Extract<
  GateCode,
  'not_connected' | 'media_offline' | 'media_refused' | 'wrong_server' | 'unexpected'
>;
type No<C extends WorkCode = WorkCode> = { readonly ok: false; readonly refusal: Refusal<C> };

const yes = <T>(value: T) => ({ ok: true, value }) as const;
const no = <C extends WorkCode>(refusal: Refusal<C>): No<C> => ({ ok: false, refusal });
const notSent = <C extends SharedCode>(refusal: Refusal<C>) =>
  ({ state: 'not_sent', refusal }) as const;
const changed = (is_on: boolean | null) => refuse('changed', { seen: null, account: null, is_on });
const DONE: { readonly state: 'done'; readonly value: NoFacts } = { state: 'done', value: {} };

/** The key of a step, only as text. The step itself is never copied. */
const keyOf = (step: StepKey): string => `${step.work_id}/${step.n}/${step.attempt}`;

const idKey = (server_id: ServerId, id: string): string => `${server_id}/${plainId(id)}`;
const makeKey = ({ server_id, name }: StepTargets['make_account']): string =>
  `${server_id}/${nameKey(name)}`;

const sameName = (a: string, b: string): boolean => nameKey(a) === nameKey(b);

// --- comparing -------------------------------------------------------------------------------

/** They move by themselves when somebody mistypes a password (D). Never compared, never copied. */
const FAILED_SIGN_INS = ['InvalidLoginAttemptCount', 'FailedLoginAttempts'];

/**
 * The fields of the home screen layout that are copied from the template and compared.
 * DECISION: the design says "home screen layout" and names no field. These are the ones the old app
 * copied (`server/role-parameters.ts` at 647d4bc). The rest belongs to one device or one account.
 */
const LAYOUT_FIELDS = [
  'RememberIndexing',
  'RememberSorting',
  'ShowBackdrop',
  'ShowSidebar',
  'ScrollDirection',
  'SortOrder',
  'SortBy',
  'IndexBy',
];
const LAYOUT_PREFERENCES =
  /^(?:homesection\d|tvhome|landing-[\w-]{1,128}|useEpisodeImagesInNextUpAndResume|enableNextVideoInfoOverlay|enableVideoRemainingTime|skipBackLength|skipForwardLength)$/;

/** Without `null`: Jellyfin leaves such a field out of its answers, so both mean "not set". */
function withoutNull(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNull);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== null && entry !== undefined)
      .map(([key, entry]) => [key, withoutNull(entry)]),
  );
}

/**
 * A policy as it is compared: every field but the counters. An access schedule is compared whole
 * apart from its `Id` and `UserId`: Jellyfin gives them anew at every write, and those of the
 * template must not reach another account (7, "1.2 review").
 */
function comparablePolicy(policy: JsonObject): JsonObject {
  const result = withoutNull(policy) as JsonObject;
  for (const counter of FAILED_SIGN_INS) delete result[counter];
  if (Array.isArray(result.AccessSchedules))
    result.AccessSchedules = result.AccessSchedules.map((entry: unknown) => {
      if (!isObject(entry)) return entry;
      const { Id: _id, UserId: _user, ...schedule } = entry;
      return schedule;
    });
  return result;
}

/**
 * DECISION: these preferences are compared, and sent, in lower case: Jellyfin answers `True` where
 * it was given `true`. An empty one means "the default" and is left out.
 */
function comparableLayout(layout: JsonObject): JsonObject {
  const result = Object.fromEntries(
    LAYOUT_FIELDS.filter((field) => layout[field] !== null && layout[field] !== undefined).map(
      (field) => [field, layout[field]],
    ),
  );
  const preferences = isObject(layout.CustomPrefs) ? Object.entries(layout.CustomPrefs) : [];
  const kept = preferences
    .filter(([key, value]) => LAYOUT_PREFERENCES.test(key) && typeof value === 'string' && value)
    .map(([key, value]) => [key, (value as string).toLowerCase()]);
  if (kept.length) result.CustomPrefs = Object.fromEntries(kept);
  return result;
}

/**
 * How an account signs in and gets a new password. A new account keeps its own two, because the
 * password that this app made must work (7, "1.2 review"). Never the template's, never compared.
 */
const SIGN_IN_PROVIDERS = ['AuthenticationProviderId', 'PasswordResetProviderId'];

/** What the template gives to an account, or what an account has of it. */
interface Content {
  readonly policy: JsonObject;
  readonly configuration: JsonObject;
  readonly layout: JsonObject;
}

function contentOf(user: MediaUser, layout: JsonObject): Content {
  const policy = comparablePolicy(user.Policy ?? {});
  for (const provider of SIGN_IN_PROVIDERS) delete policy[provider];
  return {
    policy,
    configuration: withoutNull(user.Configuration ?? {}) as JsonObject,
    layout: comparableLayout(layout),
  };
}

const ownProviders = (policy: JsonObject): JsonObject =>
  Object.fromEntries(
    SIGN_IN_PROVIDERS.filter((name) => Object.hasOwn(policy, name)).map((name) => [
      name,
      policy[name],
    ]),
  );

/** Only the fields that `sent` has. What the server adds by itself is not looked at (D). */
function onlyAsSent(actual: unknown, sent: unknown): unknown {
  if (!isObject(sent) || !isObject(actual)) return actual;
  return Object.fromEntries(
    Object.keys(sent)
      .filter((key) => Object.hasOwn(actual, key))
      .map((key) => [key, onlyAsSent(actual[key], sent[key])]),
  );
}

/** The order of the fields means nothing, the order in a list does. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isObject(value)) return value;
  return Object.keys(value)
    .sort()
    .map((key) => [key, sorted(value[key])]);
}

/** Bound to the account, so that what was planned for one never fits another. */
const fingerprint = (target: Target, value: unknown): Fingerprint =>
  createHash('sha256')
    .update(JSON.stringify([target.server, target.server_id, target.account_id, sorted(value)]))
    .digest('hex');

const policyMark = (target: Target, policy: JsonObject): Fingerprint =>
  fingerprint(target, comparablePolicy(policy));

/** Only marks that are set. The type of the carried write loop would let one be cleared (4.1, 3). */
function marksToAdd(marks: MarksToAdd): MarksToAdd {
  const given = Object.entries(marks).filter(([, value]) => value !== undefined);
  if (
    !given.length ||
    given.some(([name, value]) => !['Played', 'IsFavorite'].includes(name) || value !== true)
  )
    throw new Error('A copy may only add marks.');
  return Object.fromEntries(given);
}

// --- the gate --------------------------------------------------------------------------------

/** One client with what was seen of its last request. */
interface Link<S extends MediaServer = MediaServer> {
  readonly server: S;
  readonly server_id: ServerId<S>;
  readonly client: MediaAPI;
  /** What the client sends with, for the one request that must not carry its key. */
  readonly transport: FetchTransport;
  readonly seen: {
    /** The HTTP status of the last read that failed. */
    status: number | undefined;
    /** The last request got an answer of any kind. */
    answered: boolean;
    /** A write went out. */
    out: boolean;
    /** What the server said to the sign-in itself, not to what follows it. */
    sign_in: number | null;
  };
  /** Called directly before a write goes out. If it throws, nothing goes out. */
  goes_out: (() => void) | null;
}

type Found<S extends MediaServer> = Result<
  ServerId<S>,
  'media_offline' | 'media_refused' | 'unexpected' | 'wrong_server'
>;

type Address<S extends MediaServer> = Pick<Connected<S>, 'url' | 'key' | 'server_id'>;

type Answer<T> =
  | { readonly how: 'yes'; readonly value: T }
  | { readonly how: 'no' }
  | { readonly how: 'unclear'; readonly code: 'media_offline' | 'result_unknown' }
  | { readonly how: 'not_out'; readonly refusal: Refusal<SharedCode> };

/**
 * When an account is read to see what a request did: directly after every request of the step was
 * `answered`, or, to settle a step with a request that was not, `early` or `late` after sending.
 */
type Moment = 'answered' | 'early' | 'late';

type Switched = Awaited<ReturnType<MediaGate['switchAccount']>>;

class Gate implements MediaGate {
  private readonly lifetime = new AbortController();
  /** The steps of which a request went out, and those that a call is busy with. */
  private readonly sent = new Set<string>();
  private readonly busy = new Set<string>();
  /** The one client of a copy step that may write: the last one given out. */
  private readonly transfers = new Map<string, symbol>();
  /**
   * Makes that were answered with an account that was already there (D): the account is never
   * accepted as ours, and the make is never settled by reading. After a restart the code that is
   * recorded with the step says so.
   */
  private readonly refused_ids = new Set<string>();
  private readonly refused_makes = new Set<string>();

  constructor(private readonly options: MediaGateOptions) {}

  /** Ends every request in flight and lets no other one start. */
  close(): void {
    this.lifetime.abort();
  }

  private time(): Time {
    return new Date(this.options.now?.() ?? Date.now()).toISOString();
  }

  // --- links and reads -----------------------------------------------------------------------

  private connection<S extends MediaServer>(server: S): Result<Connected<S>, 'not_connected'> {
    const setting = this.options.records.setting(server);
    return setting.state === 'connected'
      ? yes(setting as unknown as Connected<S>)
      : no(refuse('not_connected', { service: server }));
  }

  private link<S extends MediaServer>(server: S, to: Address<S>): Link<S> {
    const { client_factory, observe_only, timeout_ms, workload } = this.options;
    const seen: Link['seen'] = { status: undefined, answered: false, out: false, sign_in: null };
    const lifetime = this.lifetime.signal;
    const transport: FetchTransport = async (url, init) => {
      lifetime.throwIfAborted();
      const signing_in = url.endsWith('/Users/AuthenticateByName');
      seen.answered = false;
      if (!isRead(init.method)) {
        link.goes_out?.();
        seen.out = true;
      }
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.any([lifetime, ...(init.signal ? [init.signal] : [])]),
      });
      seen.answered = true;
      if (signing_in) seen.sign_in = response.status;
      return response;
    };
    const guarded = observe_only ? readOnlyTransport(transport) : transport;
    const client =
      client_factory?.(to.url, to.key, server) ??
      new MediaClient(to.url, to.key, server, {
        transport: guarded,
        ...(timeout_ms === undefined ? {} : { timeoutMs: timeout_ms }),
        ...(server === 'emby' ? { workload } : {}),
      });
    const link: Link<S> = {
      server,
      server_id: to.server_id,
      transport: guarded,
      client: observe_only ? readOnlyClient(client) : client,
      seen,
      goes_out: null,
    };
    return link;
  }

  /** One call, one client, closed at the end. `refused` says how the caller answers a refusal. */
  private async on<S extends MediaServer, T>(
    server: S,
    refused: (refusal: Refusal<ListCode>) => T,
    run: (link: Link<S>) => Promise<T>,
  ): Promise<T> {
    const connection = this.connection(server);
    return connection.ok
      ? this.at(server, connection.value, refused, run)
      : refused(connection.refusal);
  }

  private async at<S extends MediaServer, T>(
    server: S,
    to: Address<S>,
    refused: (refusal: Refusal<'unexpected'>) => T,
    run: (link: Link<S>) => Promise<T>,
  ): Promise<T> {
    let link: Link<S>;
    try {
      link = this.link(server, to);
    } catch {
      return refused(refuse('unexpected')); // An address or a key that no client takes.
    }
    try {
      return await run(link);
    } finally {
      await link.client.close();
    }
  }

  private async read<T>(
    link: Link,
    read: (client: MediaAPI) => Promise<T>,
  ): Promise<Result<T, 'media_offline' | 'media_refused' | 'unexpected'>> {
    try {
      this.lifetime.signal.throwIfAborted();
      link.seen.answered = false; // A client from a factory does not say so itself.
      return yes(await read(link.client));
    } catch (error) {
      const status = error instanceof MediaError ? error.statusCode : undefined;
      const { server } = link;
      link.seen.status = status;
      if (status === 401 || status === 403) return no(refuse('media_refused', { server }));
      // Too busy, broken inside, or no answer at all: worth reading again later.
      if (status === undefined ? !link.seen.answered : status === 429 || status >= 500)
        return no(refuse('media_offline', { server }));
      return no(refuse('unexpected'));
    }
  }

  /** The server behind the address is the linked one, and the one this is about (4.1, 7). */
  private async sameServer(link: Link, expected: ServerId): Promise<Result<void, ListCode>> {
    const info = await this.read(link, (client) => client.systemInfo());
    if (!info.ok) return info;
    return info.value.Id === link.server_id && link.server_id === expected
      ? yes(undefined)
      : no(refuse('wrong_server', { server: link.server }));
  }

  private async readUser(
    link: Link,
    id: ServerAccountId,
  ): Promise<Result<MediaUser, ListCode | 'account_missing'>> {
    const user = await this.read(link, (client) => client.user(id));
    if (!user.ok)
      return link.seen.status === 404 ? no(refuse('account_missing', { account: null })) : user;
    if (!this.ofServer(link, user.value))
      return no(refuse('wrong_server', { server: link.server }));
    // An answer about another account says nothing about this one.
    return user.value.Id === id ? user : no(refuse('account_missing', { account: null }));
  }

  /** Jellyfin names its server on every account. */
  private ofServer(link: Link, user: MediaUser): boolean {
    return (
      user.ServerId === undefined || user.ServerId === null || user.ServerId === link.server_id
    );
  }

  /**
   * An administrator, the template, or no clear flag (4.1, 8). DECISION: an account whose on/off
   * flag cannot be read is protected too, as in the old app.
   */
  private isProtected(server: MediaServer, user: MediaUser): boolean {
    const template =
      server === 'jellyfin' ? this.options.records.setting('jellyfin').template_id : null;
    return (
      user.Policy?.IsAdministrator !== false ||
      typeof user.Policy.IsDisabled !== 'boolean' ||
      (template !== null && plainId(template) === plainId(user.Id))
    );
  }

  private describe<S extends MediaServer>(server: S, user: MediaUser): ReadAccount<S> {
    // No flag is not "off": nobody turned such an account off.
    const off = user.Policy?.IsDisabled;
    const is_on = typeof off === 'boolean' ? !off : null;
    return {
      account_id: user.Id as ServerAccountId<S>,
      name: user.Name,
      is_on,
      protected: this.isProtected(server, user),
      usable_as_template:
        server === 'jellyfin' && is_on === true && user.Policy?.IsAdministrator === false,
    };
  }

  /** Read directly before every write: server, ID, name, and nobody's protected account. */
  private async writable(
    link: Link,
    target: Target,
  ): Promise<Result<MediaUser & { readonly Policy: JsonObject }, GateCode>> {
    const server = await this.sameServer(link, target.server_id);
    if (!server.ok) return server;
    const user = await this.readUser(link, target.account_id);
    if (!user.ok) return user;
    const { Policy } = user.value;
    if (this.isProtected(link.server, user.value) || !Policy)
      return no(refuse('protected_account', { account: null }));
    if (user.value.Name !== target.name) return no(changed(Policy.IsDisabled === false));
    return yes({ ...user.value, Policy });
  }

  private async list<S extends MediaServer>(
    link: Link<S>,
    expected: ServerId<S>,
  ): Promise<{ readonly read_at: Time } & Result<readonly MediaUser[], ListCode>> {
    const read_at = this.time();
    const server = await this.sameServer(link, expected);
    if (!server.ok) return { read_at, ...server };
    const users = await this.read(link, (client) => client.users());
    if (!users.ok) return { read_at, ok: false, refusal: users.refusal };
    if (users.value.some((user) => !this.ofServer(link, user)))
      return { read_at, ...no(refuse('wrong_server', { server: link.server })) };
    // DECISION: a list without anybody is not whole, because every server has an administrator. Nor
    // is one that names an account twice.
    const ids = new Set(users.value.map((user) => plainId(user.Id)));
    if (!ids.size || ids.size !== users.value.length)
      return { read_at, ...no(refuse('unexpected')) };
    return { read_at, ...yes(users.value) };
  }

  async identify<S extends MediaServer>(
    server: S,
    url: PlainText,
    key: Secret,
    expected: ServerId<S> | null = null,
  ): Promise<Found<S>> {
    // The ID is what is asked for, so the link itself has none to compare with.
    const to: Address<S> = { url, key, server_id: '' as ServerId<S> };
    const fits = (found: Found<S>): Found<S> =>
      found.ok && expected !== null && found.value !== expected
        ? no(refuse('wrong_server', { server }))
        : found;
    return this.at<S, Found<S>>(server, to, no, async (link) => {
      // A saved key goes only to its own server, so ask who is there before it is sent.
      // DECISION: not for the pretend clients of the demo, which send nothing anywhere: a request
      // from here would leave the demo. A real client is asked first, also one from a factory.
      if (expected !== null && link.client instanceof MediaClient) {
        const open = fits(await this.idFrom(link, () => this.publicInfo(link, url)));
        if (!open.ok)
          // Without a key there is none that could be refused: such an answer is nonsense.
          return open.refusal.code === 'media_refused' ? no(refuse('unexpected')) : open;
      }
      return fits(await this.idFrom(link, (client) => client.systemInfo()));
    });
  }

  private async idFrom<S extends MediaServer>(
    link: Link<S>,
    read: (client: MediaAPI) => Promise<unknown>,
  ): Promise<Found<S>> {
    const info = await this.read(link, read);
    if (!info.ok) return info;
    const id = isObject(info.value) ? info.value.Id : undefined;
    return typeof id === 'string' && id.trim() ? yes(id as ServerId<S>) : no(refuse('unexpected'));
  }

  /**
   * What a server says about itself to anybody. Asked without the client, because every request of
   * a client carries the key. A redirect is not followed. The client has already checked the address.
   */
  private async publicInfo(link: Link, url: PlainText): Promise<unknown> {
    const base = new URL(url.trim()).toString().replace(/\/+$/, '');
    const response = await link.transport(`${base}/System/Info/Public`, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json', 'User-Agent': 'Jellyport' },
      signal: AbortSignal.timeout(this.options.timeout_ms ?? 30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new MediaError('The public information was not given.', response.status);
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of response.body ?? []) {
      size += part.byteLength;
      if (size > PUBLIC_INFO_BYTES) throw new MediaError('The public information is too large.');
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  }

  async accounts<S extends MediaServer>(server: S): Promise<AccountList<S>> {
    const connection = this.connection(server);
    return connection.ok
      ? this.accountsOf(server, connection.value)
      : this.partialList(server, connection.refusal);
  }

  async accountsAt<S extends MediaServer>(
    server: S,
    url: PlainText,
    key: Secret,
  ): Promise<AccountList<S>> {
    const id = await this.identify(server, url, key);
    if (!id.ok) return this.partialList(server, id.refusal);
    // From here it is the same reading, of the server that just answered.
    return this.accountsOf(server, { url, key, server_id: id.value });
  }

  private partialList<S extends MediaServer>(
    server: S,
    refusal: Refusal<ListCode>,
    read_at = this.time(),
  ): AccountList<S> {
    return { whole: false, server, read_at, refusal } as AccountList<S>;
  }

  private async accountsOf<S extends MediaServer>(
    server: S,
    to: Address<S>,
  ): Promise<AccountList<S>> {
    return this.at(
      server,
      to,
      (refusal) => this.partialList(server, refusal),
      async (link) => {
        const list = await this.list(link, link.server_id);
        if (!list.ok) return this.partialList(server, list.refusal, list.read_at);
        return {
          whole: true,
          server,
          server_id: link.server_id,
          read_at: list.read_at,
          accounts: list.value.map((user) => this.describe(server, user)),
        } as unknown as AccountList<S>;
      },
    );
  }

  async account<S extends MediaServer>(
    target: Target<S>,
  ): Promise<Result<ReadAccount<S>, GateCode>> {
    const wanted: Target = target;
    return this.on<S, Result<ReadAccount<S>, GateCode>>(wanted.server as S, no, async (link) => {
      const server = await this.sameServer(link, wanted.server_id);
      if (!server.ok) return server;
      const user = await this.readUser(link, wanted.account_id);
      if (!user.ok) return user;
      const account = this.describe(link.server, user.value);
      return account.name === wanted.name ? yes(account) : no(changed(account.is_on));
    });
  }

  async folders(): Promise<
    Result<{ readonly emby: unknown; readonly jellyfin: unknown }, GateCode>
  > {
    const read = (server: MediaServer) =>
      this.on<MediaServer, Result<unknown, GateCode>>(server, no, async (link) => {
        const same = await this.sameServer(link, link.server_id);
        if (!same.ok) return same;
        const signal = AbortSignal.timeout(this.options.timeout_ms ?? 30_000);
        return this.read(link, async (client) => client.libraryFolders?.(signal));
      });
    const emby = await read('emby');
    if (!emby.ok) return emby;
    const jellyfin = await read('jellyfin');
    return jellyfin.ok ? yes({ emby: emby.value, jellyfin: jellyfin.value }) : jellyfin;
  }

  // --- writing -------------------------------------------------------------------------------

  /** A step whose request went out, or is on its way, is never sent again (4.1, 6). */
  private async once<T>(step: StepRef, run: (goes_out: () => void) => Promise<T>): Promise<T> {
    const key = keyOf(step);
    if (this.sent.has(key) || this.busy.has(key)) throw new StepSentTwiceError();
    this.busy.add(key);
    try {
      return await run(() => this.sent.add(key));
    } finally {
      this.busy.delete(key);
    }
  }

  /** One request that changes something, sent once, and what its answer says (D). */
  private async send<T>(
    link: Link,
    goes_out: () => void,
    write: (client: MediaAPI) => Promise<T>,
  ): Promise<Answer<T>> {
    link.seen.out = false;
    link.goes_out = goes_out;
    try {
      this.lifetime.signal.throwIfAborted();
      // A client of the demo does not use our transport, so there the call itself is the sending.
      if (this.options.client_factory && !this.options.observe_only) {
        goes_out();
        link.seen.out = true;
      }
      return { how: 'yes', value: await write(link.client) };
    } catch (error) {
      if (!link.seen.out) return { how: 'not_out', refusal: this.whyNotOut(link, error) };
      const status = error instanceof MediaError ? error.statusCode : undefined;
      if (status === 401 || status === 403) return { how: 'no' };
      return {
        how: 'unclear',
        code: status !== undefined || link.seen.answered ? 'result_unknown' : 'media_offline',
      };
    } finally {
      link.goes_out = null;
    }
  }

  private whyNotOut(link: Link, error: unknown): Refusal<SharedCode> {
    if (error instanceof ObserveOnlyError || this.options.observe_only)
      return refuse('observe_only');
    return this.lifetime.signal.aborted
      ? refuse('media_offline', { server: link.server })
      : refuse('unexpected');
  }

  private unknown(server: MediaServer, code: WorkCode) {
    return {
      state: 'unknown',
      refusal:
        code === 'media_offline' ? refuse('media_offline', { server }) : refuse('result_unknown'),
    } as const;
  }

  /** Long enough after sending nothing can still take effect. Asked before reading (D). */
  private since(sent_at: Time): Moment {
    return Date.parse(this.time()) - Date.parse(sent_at) >= AFTER_SENDING_MS ? 'late' : 'early';
  }

  /**
   * As sent, as it was before, or something else (D). Only "as sent" is certain at any moment. A
   * request without an answer may still land over anything else that was read, and a yes that shows
   * no effect cannot be explained by one read.
   */
  private settledAs(
    server: MediaServer,
    found: Fingerprint,
    planned: PlannedSwitch | PlannedTemplate,
    is_on: boolean,
    moment: Moment,
  ): Settled<AccountOutcome> {
    if (found === planned.after) return DONE;
    const as_before = found === planned.before;
    if (moment === 'early' || (as_before && moment !== 'late'))
      return this.unknown(server, 'result_unknown');
    if (as_before) return { state: 'not_done', refusal: refuse('no_effect') };
    return {
      state: 'not_done',
      // By hand: here the on/off value may not be empty, and `refuse` allows that it is.
      refusal: { code: 'changed', facts: { seen: null, account: null, is_on } },
    };
  }

  // --- making an account ---------------------------------------------------------------------

  async nameFree(
    slot: Slot,
    name: PlainText,
    emby_too: boolean,
  ): Promise<Result<NameFree, GateCode | 'name_taken' | 'name_not_valid'>> {
    if (!validName(name)) return no(refuse('name_not_valid', { slot }));
    type Free = { read_at: Time; server_id: ServerId; known: ReadonlySet<ServerAccountId> };
    const free = (server: MediaServer) =>
      this.on<MediaServer, Result<Free, ListCode | 'name_taken'>>(server, no, async (link) => {
        const list = await this.list(link, link.server_id);
        if (!list.ok) return no(list.refusal);
        if (list.value.some((user) => sameName(user.Name, name)))
          return no(refuse('name_taken', { slot, name, server }));
        const known = new Set(list.value.map((user) => user.Id as ServerAccountId));
        return yes({ read_at: list.read_at, server_id: link.server_id, known });
      });
    if (emby_too) {
      const emby = await free('emby');
      if (!emby.ok) return emby;
    }
    const jellyfin = await free('jellyfin');
    if (!jellyfin.ok) return jellyfin;
    // The one place where this proof is made (section 5).
    return yes(Object.freeze({ name, ...jellyfin.value }) as unknown as NameFree);
  }

  async makeAccount(
    step: StepRef<'make_account'>,
    free: NameFree,
    login: Login,
  ): Promise<MakeOutcome> {
    return this.once<MakeOutcome>(step, async (goes_out) => {
      if (this.options.observe_only) return notSent(refuse('observe_only'));
      const { name, server_id, slot } = step.target;
      const recorded = this.options.records.stepLogin(step);
      // DECISION: a proof or a login that is not of this step is `changed`, and nothing is sent.
      // Sent with another password, the account could never be proved ours (D).
      if (
        free.name !== name ||
        free.server_id !== server_id ||
        login.name !== name ||
        recorded?.name !== name ||
        recorded.password !== login.password
      )
        return notSent(changed(null));
      return this.on<'jellyfin', MakeOutcome>('jellyfin', notSent, async (link) => {
        // The list is read again: somebody may have taken the name since the proof was made.
        const list = await this.list(link, server_id);
        if (!list.ok) return notSent(list.refusal);
        if (list.value.some((user) => sameName(user.Name, name)))
          return notSent(refuse('name_taken', { slot, name, server: 'jellyfin' }));
        const known = new Set([...free.known, ...list.value.map((user) => user.Id)].map(plainId));
        const make = makeKey(step.target);
        const answer = await this.send(
          link,
          () => {
            goes_out();
            this.refused_makes.delete(make); // DECISION: a new make of the name is judged by itself.
          },
          (client) => client.createUser(name, login.password),
        );
        if (answer.how === 'not_out') return notSent(answer.refusal);
        if (answer.how === 'no')
          return { state: 'refused', refusal: refuse('media_refused', { server: 'jellyfin' }) };
        if (answer.how === 'unclear') return this.unknown('jellyfin', answer.code);
        const made = answer.value;
        if (known.has(plainId(made.Id))) {
          this.refused_ids.add(idKey(server_id, made.Id));
          this.refused_makes.add(make);
          return { state: 'unknown', refusal: refuse('account_not_new', { slot, name }) };
        }
        // An answer about another name or another server does not say that ours was made.
        if (made.Name !== name || !this.ofServer(link, made))
          return this.unknown('jellyfin', 'result_unknown');
        return { state: 'done', value: this.jellyfinTarget(server_id, made) };
      });
    });
  }

  private jellyfinTarget(server_id: ServerId<'jellyfin'>, user: MediaUser): Target<'jellyfin'> {
    return {
      server: 'jellyfin',
      server_id,
      account_id: user.Id as ServerAccountId<'jellyfin'>,
      name: user.Name,
    };
  }

  async settleMake(
    target: StepTargets['make_account'],
    login: Login,
    sent_at: Time,
    absent_at: Time | null,
  ): Promise<{ readonly outcome: Settled<MakeOutcome>; readonly absent_at: Time | null }> {
    const { name, server_id, slot } = target;
    // With the login of another account, our own would answer 401 and be called "not ours".
    if (login.name !== name) throw new Error('This login is not of this step.');
    // The code stays the same, so that it is still known after a restart.
    const not_new = {
      outcome: { state: 'unknown', refusal: refuse('account_not_new', { slot, name }) },
      absent_at,
    } as const;
    if (this.refused_makes.has(makeKey(target))) return not_new;
    const open = (code: WorkCode, absent: Time | null) => ({
      outcome: this.unknown('jellyfin', code),
      absent_at: absent,
    });
    return this.on<
      'jellyfin',
      { readonly outcome: Settled<MakeOutcome>; readonly absent_at: Time | null }
    >(
      'jellyfin',
      (refusal) => open(refusal.code, absent_at),
      async (link) => {
        const list = await this.list(link, server_id);
        // A list that is not whole says nothing, so an earlier absence still counts.
        if (!list.ok) return open(list.refusal.code, absent_at);
        const alike = list.value.filter((user) => sameName(user.Name, name));
        if (!alike.length) {
          const read = Date.parse(list.read_at);
          const sent = Date.parse(sent_at);
          const first = absent_at === null ? NaN : Date.parse(absent_at);
          // Only an earlier list of this very attempt counts as the first one.
          if (!(first >= sent && first <= read)) return open('result_unknown', list.read_at);
          return read - first >= BETWEEN_LISTS_MS && read - sent >= AFTER_SENDING_MS
            ? { outcome: { state: 'not_done', refusal: refuse('no_effect') }, absent_at }
            : open('result_unknown', absent_at);
        }
        // Two that differ only in letter case, neither exact: nobody can say which one to try.
        const found =
          alike.find((user) => user.Name === name) ?? (alike.length === 1 ? alike[0] : undefined);
        if (!found) return open('result_unknown', null);
        if (this.refused_ids.has(idKey(server_id, found.Id))) return not_new;
        const proof = await this.signIn(link, found, login);
        if (proof === 'ours')
          return {
            outcome: { state: 'done', value: this.jellyfinTarget(server_id, found) },
            absent_at: null,
          };
        if (proof === 'not_ours')
          return {
            outcome: { state: 'not_done', refusal: refuse('name_appeared', { slot, name }) },
            absent_at: null,
          };
        return open(proof, null);
      },
    );
  }

  /**
   * Signs in once with the password of the step, and out again (D). Only the 401 of the sign-in
   * itself says "not ours". A `false`, a 403, no answer, or a 401 to what comes after a sign-in that
   * worked proves nothing.
   */
  private async signIn(
    link: Link<'jellyfin'>,
    user: MediaUser,
    login: Login,
  ): Promise<'ours' | 'not_ours' | 'result_unknown' | 'media_offline'> {
    const { client, seen } = link;
    // The sign-in client is not covered by the check of the transport alone (J).
    if (this.options.observe_only || !client.verifyCreatedAccount) return 'result_unknown';
    seen.sign_in = null;
    try {
      const ours = await client.verifyCreatedAccount(
        link.server_id,
        user.Id,
        login.name,
        login.password,
      );
      return ours ? 'ours' : 'result_unknown';
    } catch (error) {
      const status = this.options.client_factory
        ? (error as { statusCode?: unknown }).statusCode
        : seen.sign_in;
      if (status === 401) return 'not_ours';
      return seen.answered ? 'result_unknown' : 'media_offline';
    }
  }

  // --- the template --------------------------------------------------------------------------

  /** The template as it is now. To settle, only the names of its fields are needed. */
  private async templateContent(
    link: Link,
    template_id: ServerAccountId<'jellyfin'>,
    to: 'apply' | 'settle',
  ): Promise<Result<Content, GateCode>> {
    const user = await this.readUser(link, template_id);
    if (!user.ok)
      return user.refusal.code === 'account_missing'
        ? no(refuse('template_unusable'))
        : no(user.refusal);
    if (to === 'apply' && !this.describe('jellyfin', user.value).usable_as_template)
      return no(refuse('template_unusable'));
    const layout = await this.layout(link, template_id);
    return layout.ok ? yes(contentOf(user.value, layout.value)) : layout;
  }

  private async layout(link: Link, id: ServerAccountId): Promise<Result<JsonObject, GateCode>> {
    return this.read(link, async (client) => {
      if (!client.displayPreferences) throw new Error('This client has no home screen layout.');
      return client.displayPreferences(id);
    });
  }

  /** Everything that `planTemplate` and `applyTemplate` read. The account itself comes last. */
  private async readForTemplate(link: Link, target: Target<'jellyfin'>) {
    const { template_id } = this.options.records.setting('jellyfin');
    if (template_id === null) return no(refuse('no_template'));
    const server = await this.sameServer(link, target.server_id);
    if (!server.ok) return server;
    const wanted = await this.templateContent(link, template_id, 'apply');
    if (!wanted.ok) return wanted;
    const layout = await this.layout(link, target.account_id);
    if (!layout.ok) return layout;
    const user = await this.writable(link, target);
    if (!user.ok) return user;
    // DECISION: the permissions of the template would turn an account on that somebody turned off.
    if (user.value.Policy.IsDisabled !== false) return no(changed(false));
    const planned: PlannedTemplate = {
      template_id,
      before: this.contentMark(target, contentOf(user.value, layout.value), wanted.value),
      after: fingerprint(target, wanted.value),
    };
    return yes({
      planned,
      wanted: wanted.value,
      layout: layout.value,
      providers: ownProviders(user.value.Policy),
    });
  }

  private contentMark(target: Target, actual: Content, sent: Content): Fingerprint {
    return fingerprint(target, onlyAsSent(actual, sent));
  }

  async planTemplate(target: Target<'jellyfin'>): Promise<Result<PlannedTemplate, GateCode>> {
    return this.on<'jellyfin', Result<PlannedTemplate, GateCode>>('jellyfin', no, async (link) => {
      const read = await this.readForTemplate(link, target);
      return read.ok ? yes(read.value.planned) : read;
    });
  }

  async applyTemplate(
    step: StepRef<'apply_template'>,
    planned: PlannedTemplate,
  ): Promise<AccountOutcome> {
    return this.once<AccountOutcome>(step, async (goes_out) => {
      if (this.options.observe_only) return notSent(refuse('observe_only'));
      const { target } = step;
      return this.on<'jellyfin', AccountOutcome>('jellyfin', notSent, async (link) => {
        const read = await this.readForTemplate(link, target);
        if (!read.ok) return notSent(read.refusal);
        const { wanted, layout, providers, planned: now } = read.value;
        if (
          now.template_id !== planned.template_id ||
          now.before !== planned.before ||
          now.after !== planned.after
        )
          return notSent(changed(true));
        const id = target.account_id;
        // Permissions first: until then a new account may see everything.
        const writes: ((client: MediaAPI) => Promise<unknown>)[] = [
          (client) => client.setPolicy(id, { ...wanted.policy, ...providers }),
        ];
        // An empty part would reset what the server gave the account.
        if (Object.keys(wanted.configuration).length)
          writes.push((client) => client.setConfiguration(id, wanted.configuration));
        if (Object.keys(wanted.layout).length)
          writes.push(async (client) => {
            if (!client.setDisplayPreferences) throw new Error('No home screen layout.');
            // Over what the account has, so that its own ID stays and the template's never comes.
            await client.setDisplayPreferences(id, {
              ...layout,
              ...wanted.layout,
              CustomPrefs: {
                ...(isObject(layout.CustomPrefs) ? layout.CustomPrefs : {}),
                ...(isObject(wanted.layout.CustomPrefs) ? wanted.layout.CustomPrefs : {}),
              },
            });
          });
        for (const [index, write] of writes.entries()) {
          // Read again before each: the account can become an administrator in between.
          if (index > 0 && !(await this.writable(link, target)).ok) break;
          const answer = await this.send(link, goes_out, write);
          if (answer.how === 'yes') continue;
          if (answer.how === 'unclear') return this.unknown('jellyfin', answer.code);
          if (index > 0) break;
          return answer.how === 'no'
            ? { state: 'refused', refusal: refuse('media_refused', { server: 'jellyfin' }) }
            : notSent(answer.refusal);
        }
        // Something was sent, so from here only reading says what is there.
        return this.compareTemplate(link, target, planned, wanted, 'answered');
      });
    });
  }

  private async compareTemplate(
    link: Link,
    target: Target<'jellyfin'>,
    planned: PlannedTemplate,
    sent: Content,
    moment: Moment,
  ): Promise<Settled<AccountOutcome>> {
    const server = await this.sameServer(link, target.server_id);
    if (!server.ok) return this.unknown('jellyfin', server.refusal.code);
    const layout = await this.layout(link, target.account_id);
    if (!layout.ok) return this.unknown('jellyfin', layout.refusal.code);
    const user = await this.readUser(link, target.account_id);
    if (!user.ok) return this.unknown('jellyfin', user.refusal.code);
    const { Policy } = user.value;
    // An account that is read back without its permissions proves nothing.
    if (typeof Policy?.IsDisabled !== 'boolean') return this.unknown('jellyfin', 'result_unknown');
    return this.settledAs(
      'jellyfin',
      this.contentMark(target, contentOf(user.value, layout.value), sent),
      planned,
      !Policy.IsDisabled,
      moment,
    );
  }

  /**
   * After a restart nobody knows any more which fields were sent, only their fingerprint. The
   * template is read for the names of its fields; the values compared are those of the account.
   * DECISION: without a readable template the result stays unknown. If the template was edited
   * meanwhile it can end as `changed`, never wrongly as done.
   */
  async settleTemplate(
    target: Target<'jellyfin'>,
    planned: PlannedTemplate,
    sent_at: Time,
  ): Promise<Settled<AccountOutcome>> {
    const moment = this.since(sent_at);
    return this.on<'jellyfin', Settled<AccountOutcome>>(
      'jellyfin',
      (refusal) => this.unknown('jellyfin', refusal.code),
      async (link) => {
        const server = await this.sameServer(link, target.server_id);
        if (!server.ok) return this.unknown('jellyfin', server.refusal.code);
        const sent = await this.templateContent(link, planned.template_id, 'settle');
        if (!sent.ok) return this.unknown('jellyfin', sent.refusal.code);
        return this.compareTemplate(link, target, planned, sent.value, moment);
      },
    );
  }

  // --- turning on and off --------------------------------------------------------------------

  /** The whole policy with only the on/off field changed (D). */
  private switched(policy: JsonObject, on: boolean): JsonObject {
    return { ...policy, IsDisabled: !on };
  }

  async planSwitch(
    target: Target,
    on: boolean,
  ): Promise<Result<PlannedSwitch | { readonly already: true }, GateCode>> {
    return this.on<MediaServer, Result<PlannedSwitch | { readonly already: true }, GateCode>>(
      target.server,
      no,
      async (link) => {
        const user = await this.writable(link, target);
        if (!user.ok) return user;
        const { Policy } = user.value;
        if (Policy.IsDisabled === !on) return yes({ already: true });
        return yes({
          before: policyMark(target, Policy),
          after: policyMark(target, this.switched(Policy, on)),
        });
      },
    );
  }

  async switchAccount(
    step: StepRef<'turn_on' | 'turn_off'>,
    planned: PlannedSwitch,
  ): Promise<Switched> {
    return this.once<Switched>(step, async (goes_out) => {
      if (this.options.observe_only) return notSent(refuse('observe_only'));
      const { target } = step;
      return this.on<MediaServer, Switched>(target.server, notSent, async (link) => {
        const user = await this.writable(link, target);
        if (!user.ok) return notSent(user.refusal);
        const { Policy } = user.value;
        const on = step.action === 'turn_on';
        // Somebody else already did it. Nothing to send, whatever else they changed (D).
        if (Policy.IsDisabled === !on) return { state: 'already', target };
        const next = this.switched(Policy, on);
        // Somebody changed a permission since, or the plan is of something else.
        if (
          policyMark(target, Policy) !== planned.before ||
          policyMark(target, next) !== planned.after
        )
          return notSent(changed(Policy.IsDisabled === false));
        const answer = await this.send(link, goes_out, (client) =>
          client.setPolicy(target.account_id, next),
        );
        if (answer.how === 'not_out') return notSent(answer.refusal);
        if (answer.how === 'no')
          return {
            state: 'refused',
            refusal: refuse('media_refused', { server: target.server }),
          };
        if (answer.how === 'unclear') return this.unknown(target.server, answer.code);
        return this.compareSwitch(link, target, planned, 'answered');
      });
    });
  }

  /** DECISION: settling looks at the ID and the server only. A new name changes no permission. */
  private async compareSwitch(
    link: Link,
    target: Target,
    planned: PlannedSwitch,
    moment: Moment,
  ): Promise<Settled<AccountOutcome>> {
    const server = await this.sameServer(link, target.server_id);
    if (!server.ok) return this.unknown(target.server, server.refusal.code);
    const user = await this.readUser(link, target.account_id);
    if (!user.ok) return this.unknown(target.server, user.refusal.code);
    const { Policy } = user.value;
    if (typeof Policy?.IsDisabled !== 'boolean')
      return this.unknown(target.server, 'result_unknown');
    return this.settledAs(
      target.server,
      policyMark(target, Policy),
      planned,
      !Policy.IsDisabled,
      moment,
    );
  }

  async settleSwitch(
    target: Target,
    planned: PlannedSwitch,
    sent_at: Time,
  ): Promise<Settled<AccountOutcome>> {
    const moment = this.since(sent_at);
    return this.on<MediaServer, Settled<AccountOutcome>>(
      target.server,
      (refusal) => this.unknown(target.server, refusal.code),
      (link) => this.compareSwitch(link, target, planned, moment),
    );
  }

  // --- copying -------------------------------------------------------------------------------

  async marksSafe(): Promise<Result<void, GateCode | 'marks_not_safe'>> {
    return this.on<'jellyfin', Result<void, GateCode | 'marks_not_safe'>>(
      'jellyfin',
      no,
      async (link) => {
        const server = await this.sameServer(link, link.server_id);
        if (!server.ok) return server;
        const able = await this.read(link, async (client) => client.migrationCapabilities?.());
        if (!able.ok && able.refusal.code === 'media_offline') return no(able.refusal);
        // A description that is hidden or cannot be read does not say that it is safe.
        return able.ok && able.value?.userData
          ? yes(undefined)
          : no(refuse('marks_not_safe', { pair: null, copy: null }));
      },
    );
  }

  async openTransfer(
    step: StepRef<'copy'>,
    may_be_off: boolean,
  ): Promise<Result<TransferClient, GateCode | 'jellyfin_not_ready'>> {
    const key = keyOf(step);
    if (this.sent.has(key)) throw new StepSentTwiceError();
    const target = step.target.to;
    const connection = this.connection('jellyfin');
    if (!connection.ok) return connection;
    const pinned = connection.value;
    const opened = await this.on<'jellyfin', Result<Fingerprint, GateCode | 'jellyfin_not_ready'>>(
      'jellyfin',
      no,
      async (link) => {
        const user = await this.writable(link, target);
        if (!user.ok) return user;
        if (!may_be_off && user.value.Policy.IsDisabled !== false)
          return no(refuse('jellyfin_not_ready', { pair: null, reason: 'jellyfin_off' }));
        return yes(policyMark(target, user.value.Policy));
      },
    );
    if (!opened.ok) return opened;

    const mine = Symbol();
    if (this.sent.has(key)) throw new StepSentTwiceError();
    this.transfers.set(key, mine);
    const link = this.link('jellyfin', pinned);
    const goes_out = () => {
      if (this.transfers.get(key) !== mine) throw new StoppedMark(new StepSentTwiceError());
      // The carried client reads the API description before the first mark: a check can refuse then.
      if (stopped) throw new StoppedMark(new MarkRefusedError(stopped));
      this.sent.add(key);
    };
    link.goes_out = goes_out;

    let left = 0;
    let stopped: Refusal<WorkCode> | null = null;
    let checking: Promise<Result<void, WorkCode>> | null = null;
    const check = async (): Promise<Result<void, WorkCode>> => {
      if (this.options.observe_only) return no(refuse('observe_only'));
      const now = this.connection('jellyfin');
      if (!now.ok) return now;
      // The marks go to the address of the start, so that one has to be the one that is checked.
      if (now.value.url !== pinned.url || now.value.key !== pinned.key) return no(changed(null));
      const user = await this.on<'jellyfin', Result<MediaUser, GateCode>>('jellyfin', no, (fresh) =>
        this.writable(fresh, target),
      );
      if (!user.ok) return user;
      const policy = user.value.Policy ?? {};
      return policyMark(target, policy) === opened.value
        ? yes(undefined)
        : no(changed(policy.IsDisabled === false));
    };
    const recheck = (): Promise<Result<void, WorkCode>> => {
      if (stopped) return Promise.resolve(no(stopped));
      return (checking ??= check()
        .then((result) => {
          left = result.ok ? MARKS_PER_CHECK : 0;
          // A read that failed may be repeated. Everything else ends this client for good.
          if (!result.ok && !['media_offline', 'unexpected'].includes(result.refusal.code))
            stopped = result.refusal;
          return result;
        })
        .finally(() => {
          checking = null;
        }));
    };
    return yes(
      Object.freeze<TransferClient>({
        ...this.reader(link, target),
        migrationCapabilities: async (probe) => {
          if (probe) this.onlyFor(target, probe.userId);
          if (probe && probe.serverId !== target.server_id)
            throw new Error('This client is bound to one server.');
          if (!link.client.migrationCapabilities)
            return { userData: false, privatePlaylists: false };
          return link.client.migrationCapabilities(probe);
        },
        updateUserData: async (userId, itemId, marks) => {
          this.onlyFor(target, userId);
          const adding = marksToAdd(marks);
          if (this.transfers.get(key) !== mine) throw new StepSentTwiceError();
          // Transfer asks for this check itself. If it did not, no mark goes out without one.
          while (left <= 0) {
            const result = await recheck();
            if (!result.ok) throw new MarkRefusedError(result.refusal);
          }
          if (stopped) throw new MarkRefusedError(stopped);
          left--;
          this.lifetime.signal.throwIfAborted();
          if (!link.client.updateUserData)
            throw new MarkRefusedError(refuse('marks_not_safe', { pair: null, copy: null }));
          try {
            if (this.options.client_factory && !this.options.observe_only) goes_out();
            await link.client.updateUserData(target.account_id, itemId, adding);
          } catch (error) {
            throw error instanceof StoppedMark ? error.why : error;
          }
        },
        recheck,
      }),
    );
  }

  /** Reads for a copy that is settled. DECISION: by ID and server only, as for a switch. */
  async openTransferReader(target: Target<'jellyfin'>): Promise<Result<TransferReader, GateCode>> {
    return this.on<'jellyfin', Result<TransferReader, GateCode>>('jellyfin', no, async (link) => {
      const server = await this.sameServer(link, target.server_id);
      if (!server.ok) return server;
      const user = await this.readUser(link, target.account_id);
      if (!user.ok) return user;
      const connection = this.connection('jellyfin');
      if (!connection.ok) return connection;
      return yes(Object.freeze(this.reader(this.link('jellyfin', connection.value), target)));
    });
  }

  private reader(link: Link<'jellyfin'>, target: Target<'jellyfin'>): TransferReader {
    return {
      target,
      destinationItems: async (userId, candidates) => {
        this.onlyFor(target, userId);
        this.lifetime.signal.throwIfAborted();
        if (!link.client.destinationItems)
          throw new Error('This client cannot read the flags of titles.');
        return link.client.destinationItems(target.account_id, candidates);
      },
    };
  }

  private onlyFor(target: Target<'jellyfin'>, userId: string): void {
    if (userId !== target.account_id) throw new Error('This client is bound to one account.');
  }
}

export function createMediaGate(options: MediaGateOptions): MediaGate {
  return new Gate(options);
}
