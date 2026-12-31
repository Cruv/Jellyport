/**
 * A function for every route that a screen uses (decision E of
 * docs/rewrite/design/04-architecture.md). What goes in and what comes out are the types of
 * `answers.ts`. `seen` is part of the body wherever the design asks for it, so it cannot be left
 * out. A `request_id` is made here, one for each tap.
 */
import type {
  PersonId,
  RouteAnswers,
  RouteBodies,
  RouteQueries,
  Secret,
  Seen,
  WorkId,
} from '../../server/http/answers.js';
import type { Outcome, UnreachedOutcome } from './request.js';
import type { InsideRoute, Session } from './session.js';

type BodyRoute = Extract<InsideRoute, keyof RouteBodies>;
type TapRoute = {
  [R in BodyRoute]: RouteBodies[R] extends { readonly request_id: string } ? R : never;
}[BodyRoute];
type PlainRoute = Exclude<BodyRoute, TapRoute>;
type WithoutId<B> = B extends unknown ? Omit<B, 'request_id'> : never;
/** The body as the caller gives it: without the `request_id`, which is not theirs to choose. */
export type TapBodies = { readonly [R in TapRoute]: WithoutId<RouteBodies[R]> };

type OnPerson<R> = Extract<R, `POST /api/people/:id/${string}`>;
type OnWork<R> = Extract<R, `POST /api/work/:id/${string}`>;
type OnNobody<R> = Exclude<R, OnPerson<R> | OnWork<R>>;

/**
 * How a tap ends that creates work. `again` sends the very same request once more, with its
 * `request_id`, so the server does nothing twice. It works as long as the session does.
 */
export type TapOutcome<T> =
  | Exclude<Outcome<T>, UnreachedOutcome>
  | (UnreachedOutcome & { readonly again: () => Promise<TapOutcome<T>> });

/** A UUID. `crypto.randomUUID` is missing on a page over plain HTTP, which a home server often is. */
function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

const isSecret = (typed: string): typed is Secret => typed.length > 0;
/** What stands in a field for a password, key or token. Null when it is empty: keep the saved one. */
export const typedSecret = (typed: string): Secret | null => (isSecret(typed) ? typed : null);

export type Api = ReturnType<typeof createApi>;

/** `changed` is called after every change, however it ended. */
export function createApi(session: Session, changed: () => void) {
  const { call } = session;

  async function change<R extends BodyRoute | 'POST /api/refresh'>(
    route: R,
    id: number | undefined,
    body: string | undefined,
    within: AbortSignal,
  ): Promise<Outcome<RouteAnswers[R]>> {
    const outcome = await call(
      route,
      { ...(id === undefined ? {} : { id }), ...(body === undefined ? {} : { body }) },
      within,
    );
    changed();
    return outcome;
  }

  /** How many changes were begun in this page, whatever their route. */
  let begun = 0;
  /**
   * DECISION: a double tap is one tap. Of the changes of one route: while one is under way, another
   * with the same ID and content in the same session is the same one, with one request and one
   * outcome for both. Without this the second would be done twice, or be told that something changed.
   *
   * That goes only for the change that was begun last, whatever its route. After free access, the plan
   * and free access again, the third is no double tap: joined to the first, it would be called done
   * and the plan would stay. `seen` does not tell them apart, because it is the old one again once the
   * facts are. The cost: a tap that hangs, another change and the first tap again are two requests.
   * Questions do not count, and neither do `refresh`, `lookInDiscord` and `checkWork`, which only
   * look: they are never joined, because what was put right since the first began is only in the next.
   */
  function oneAtATime<T>() {
    interface UnderWay {
      readonly nth: number;
      readonly what: string;
      readonly within: AbortSignal;
      readonly ended: Promise<T>;
    }
    let last: UnderWay | null = null;
    return (what: string, within: AbortSignal, send: () => Promise<T>): Promise<T> => {
      if (last?.nth === begun && last.what === what && last.within === within) return last.ended;
      // What is sent again after its session is refused, and takes no place of one of the next.
      if (within.aborted) return send();
      const deliver = async (): Promise<T> => {
        const outcome = await send();
        // Before anybody hears of the end, so that what they tap then is a new tap. Another one can
        // be under way by now.
        if (last === mine) last = null;
        return outcome;
      };
      begun += 1;
      const mine: UnderWay = { nth: begun, what, within, ended: deliver() };
      last = mine;
      return mine.ended;
    };
  }

  function plain<R extends PlainRoute>(route: R) {
    const join = oneAtATime<Outcome<RouteAnswers[R]>>();
    return (id: number | undefined, sent: RouteBodies[R]) => {
      const body = JSON.stringify(sent);
      const within = session.life();
      return join(JSON.stringify([id, body]), within, () => change(route, id, body, within));
    };
  }
  function tap<R extends TapRoute>(route: R) {
    type Ended = Promise<TapOutcome<RouteAnswers[R]>>;
    const join = oneAtATime<Awaited<Ended>>();
    return (id: number | undefined, sent: TapBodies[R]): Ended => {
      const what = JSON.stringify([id, sent]);
      const body = JSON.stringify({ ...sent, request_id: newRequestId() });
      const within = session.life();
      const send = async (): Ended => {
        const outcome = await change(route, id, body, within);
        return outcome.how === 'unreached' ? { ...outcome, again } : outcome;
      };
      const again = () => join(what, within, send);
      return again();
    };
  }

  const onPerson = <R extends OnPerson<PlainRoute>>(route: R) => {
    const send = plain(route);
    return (id: PersonId, sent: RouteBodies[R]) => send(id, sent);
  };
  const tapOnPerson = <R extends OnPerson<TapRoute>>(route: R) => {
    const send = tap(route);
    return (id: PersonId, sent: TapBodies[R]) => send(id, sent);
  };
  const onWork = <R extends OnWork<PlainRoute>>(route: R) => {
    const send = plain(route);
    return (id: WorkId, sent: RouteBodies[R]) => send(id, sent);
  };
  const save = <R extends OnNobody<PlainRoute>>(route: R) => {
    const send = plain(route);
    return (sent: RouteBodies[R]) => send(undefined, sent);
  };
  const tapAlone = <R extends OnNobody<TapRoute>>(route: R) => {
    const send = tap(route);
    return (sent: TapBodies[R]) => send(undefined, sent);
  };

  return {
    // The session and the first setup.
    session: session.look,
    login: session.login,
    logout: session.logout,
    setup: session.setup,
    setupConnect: session.setupConnect,
    setupComplete: session.setupComplete,

    // What there is to see.
    state: (seen: Seen | null, signal?: AbortSignal) =>
      call('GET /api/state', { query: { seen }, signals: [signal] }),
    person: (id: PersonId, signal?: AbortSignal) =>
      call('GET /api/people/:id', { id, signals: [signal] }),
    history: ({ before, person, find }: RouteQueries['GET /api/history'], signal?: AbortSignal) =>
      call('GET /api/history', { query: { before, person, find }, signals: [signal] }),
    /** Never joined: whoever asks during a reading gets the next one, for which the server sees. */
    refresh: () => change('POST /api/refresh', undefined, undefined, session.life()),

    // One person.
    addSomeone: tapAlone('POST /api/people'),
    makeAccounts: tapOnPerson('POST /api/people/:id/make-accounts'),
    move: tapOnPerson('POST /api/people/:id/move'),
    endEmby: tapOnPerson('POST /api/people/:id/end-emby'),
    turnOff: tapOnPerson('POST /api/people/:id/turn-off'),
    turnOn: tapOnPerson('POST /api/people/:id/turn-on'),
    keep: tapOnPerson('POST /api/people/:id/keep'),
    leave: onPerson('POST /api/people/:id/leave'),
    notTheirs: onPerson('POST /api/people/:id/not-theirs'),
    sendLogin: tapOnPerson('POST /api/people/:id/login/send'),
    /** The one answer with a password. It goes to the caller and is kept nowhere. */
    showLogin: onPerson('POST /api/people/:id/login/show'),
    loginReceived: onPerson('POST /api/people/:id/login/received'),

    // Work, and several people at once.
    /** Never joined, like `refresh`: a server that was repaired since is only seen by the next look. */
    checkWork: (id: WorkId, sent: RouteBodies['POST /api/work/:id/check']) =>
      change('POST /api/work/:id/check', id, JSON.stringify(sent), session.life()),
    tryAgain: onWork('POST /api/work/:id/again'),
    stopWork: onWork('POST /api/work/:id/stop'),
    group: tapAlone('POST /api/group'),

    // Whose account?
    matches: (signal?: AbortSignal) => call('GET /api/matches', { signals: [signal] }),
    acceptMatches: save('POST /api/matches/accept'),
    refuseMatch: save('POST /api/matches/no'),
    notInDiscord: save('POST /api/matches/not-in-discord'),

    // Setup.
    settings: (signal?: AbortSignal) => call('GET /api/settings', { signals: [signal] }),
    saveJellyfin: save('PUT /api/settings/jellyfin'),
    saveEmby: save('PUT /api/settings/emby'),
    saveDiscord: save('PUT /api/settings/discord'),
    savePlans: save('PUT /api/settings/plans'),
    saveBackups: save('PUT /api/settings/backups'),
    saveSwitch: save('PUT /api/settings/switches'),
    disconnectEmby: save('POST /api/settings/emby/disconnect'),
    forgetEmby: save('POST /api/settings/emby/forget'),
    /** Never joined, like `refresh`: it only looks, and a role made since is only in the next. */
    lookInDiscord: (sent: RouteBodies['POST /api/settings/discord/look']) =>
      change('POST /api/settings/discord/look', undefined, JSON.stringify(sent), session.life()),
    runBackup: save('POST /api/backups/run'),
    releaseBackup: save('POST /api/backups/release'),
  };
}
