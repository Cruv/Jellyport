/**
 * Whether something that came back is an answer of our server (decision E of
 * docs/rewrite/design/04-architecture.md). A proxy in front of the app can answer in its place, with
 * a page or with JSON of its own. What passes here has the type that `answers.ts` gives it.
 *
 * DECISION: the fields of the answer are looked for by name, and what is inside them is not looked
 * at, but for the three lists of the state, which the client itself reads. The table is typed by `answers.ts`, so a field that is added or renamed there is a type error
 * here.
 */
import type {
  PersonAnswer,
  Refusal,
  Route,
  RouteAnswers,
  SettingsAnswer,
  StateAnswer,
} from '../../server/http/answers.js';
import { ROUTE_CODES, SHARED_CODES, type RouteCode } from '../../server/http/codes.js';

/** Every route but the check of the container. */
export type UsedRoute = Exclude<Route, 'GET /health'>;

/** The fields that an answer must have. One that must not be there (`NoSecret`) is left out. */
type Fields<A> = { readonly [K in keyof A as undefined extends A[K] ? never : K]: true };

const SESSION = {
  signed_in: true,
  token: true,
  demo: true,
  setup: true,
  carried: true,
  build_revision: true,
} as const;
const SETUP = { session: true, url: true, templates: true } as const;
/** In both forms of the state. */
const STATE = { unchanged: true, seen: true } as const;
const WHOLE_STATE: Fields<Extract<StateAnswer, { unchanged: false }>> = {
  ...STATE,
  people: true,
  needs: true,
  work: true,
  services: true,
  backups: true,
};
const STATE_LISTS = [
  'people',
  'needs',
  'work',
] as const satisfies readonly (keyof typeof WHOLE_STATE)[];
const PERSON: Fields<PersonAnswer> = {
  person: true,
  slots: true,
  history: true,
  work: true,
  needs: true,
  next: true,
  by_hand: true,
};
const WORK = {
  id: true,
  person_id: true,
  kind: true,
  by: true,
  state: true,
  waits_for: true,
  refusal: true,
  created_at: true,
  finished_at: true,
  steps: true,
} as const;
const PERSON_AND_WORK = { person: true, work: true } as const;
const RESULTS = { results: true } as const;
const MATCHES = {
  seen: true,
  same_name: true,
  guesses: true,
  fits_several: true,
  rest: true,
  can_be_picked: true,
  protected_no_move: true,
} as const;
const SETTINGS: Fields<SettingsAnswer> = {
  jellyfin: true,
  emby: true,
  discord: true,
  plans: true,
  switches: true,
  backups: true,
  folders: true,
  first_start: true,
  facts: true,
};
const BACKUPS = {
  helper: true,
  folder: true,
  jellyfin: true,
  emby_history: true,
  own_copy: true,
} as const;

const FIELDS: { readonly [R in UsedRoute]: Fields<RouteAnswers[R]> } = {
  'GET /api/session': SESSION,
  'POST /api/login': SESSION,
  'POST /api/logout': SESSION,
  'GET /api/setup': SETUP,
  'POST /api/setup/connect': SETUP,
  'POST /api/setup/complete': SESSION,
  'GET /api/state': STATE,
  'GET /api/people/:id': PERSON,
  'GET /api/history': { history: true, more: true },
  'POST /api/refresh': STATE,
  'POST /api/people': PERSON_AND_WORK,
  'POST /api/people/:id/make-accounts': WORK,
  'POST /api/people/:id/move': WORK,
  'POST /api/people/:id/end-emby': WORK,
  'POST /api/people/:id/turn-off': WORK,
  'POST /api/people/:id/turn-on': WORK,
  'POST /api/people/:id/keep': PERSON_AND_WORK,
  'POST /api/people/:id/leave': PERSON,
  'POST /api/people/:id/not-theirs': PERSON,
  'POST /api/people/:id/login/send': WORK,
  'POST /api/people/:id/login/show': {
    name: true,
    password: true,
    public_url: true,
    still_kept: true,
  },
  'POST /api/people/:id/login/received': PERSON,
  'POST /api/work/:id/check': WORK,
  'POST /api/work/:id/again': WORK,
  'POST /api/work/:id/stop': WORK,
  'POST /api/group': RESULTS,
  'GET /api/matches': MATCHES,
  'POST /api/matches/accept': RESULTS,
  'POST /api/matches/no': MATCHES,
  'POST /api/matches/not-in-discord': MATCHES,
  'GET /api/settings': SETTINGS,
  'PUT /api/settings/jellyfin': SETTINGS,
  'PUT /api/settings/emby': SETTINGS,
  'PUT /api/settings/discord': SETTINGS,
  'PUT /api/settings/plans': SETTINGS,
  'PUT /api/settings/backups': SETTINGS,
  'PUT /api/settings/switches': SETTINGS,
  'POST /api/settings/emby/disconnect': SETTINGS,
  'POST /api/settings/emby/forget': SETTINGS,
  'POST /api/settings/discord/look': { application_id: true, servers: true, roles: true },
  'POST /api/backups/run': BACKUPS,
  'POST /api/backups/release': BACKUPS,
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const hasAll = (value: Readonly<Record<string, unknown>>, fields: object): boolean =>
  Object.keys(fields).every((field) => Object.hasOwn(value, field));

/** The answer of this route. The one place that gives an answer its type. */
export function isAnswer<R extends UsedRoute>(route: R, body: unknown): body is RouteAnswers[R] {
  if (!isRecord(body) || !hasAll(body, FIELDS[route])) return false;
  if (FIELDS[route] !== STATE || body.unchanged === true) return true;
  return hasAll(body, WHOLE_STATE) && STATE_LISTS.every((field) => Array.isArray(body[field]));
}

const CODES: ReadonlySet<unknown> = new Set([...ROUTE_CODES, ...SHARED_CODES]);

/** `{ code, facts }` with a code of the list. The one place that gives a refusal its type. */
export const isRefusal = (body: unknown): body is Refusal<RouteCode> =>
  isRecord(body) && CODES.has(body.code) && isRecord(body.facts);
