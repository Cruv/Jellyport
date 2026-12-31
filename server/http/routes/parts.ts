/**
 * What the routes are made of (decision E of docs/rewrite/design/04-architecture.md): the parts that
 * `server/main.ts` hands them, and what they all ask before they act.
 *
 * A route waits first and decides then. `look` awaits the two nightly files and the backup status;
 * from there to the save nothing waits, so what was checked is what is saved.
 */
import type {
  FilesReady,
  LeftHolds,
  Person,
  PeopleInput,
  RecordsView,
  Records,
  RunReading,
  RunWork,
  Result,
} from '../../contracts.js';
import type { Links, Listed } from '../../people/links.js';
import { matches } from '../../people/matches.js';
import {
  leftFor,
  listed,
  questions,
  situationOf,
  worldOf,
  type Situation,
  type World,
} from '../../people/questions.js';
import { offers, type Offers } from '../../people/offers.js';
import { seenOfPerson } from '../../people/seen.js';
import { refuse } from '../../refuse.js';
import type { RoleNameOf } from '../../role-names.js';
import type { SettingsService } from '../../settings-service.js';
import type { Engine } from '../../work/engine.js';
import type {
  BackupStatus,
  MatchesAnswer,
  NightlyFile,
  PersonId,
  PlainText,
  Refusal,
  Seen,
  Time,
} from '../answers.js';
import type { RouteCode } from '../codes.js';
import { Refused } from '../errors.js';
import type { Guard } from '../guard.js';
import type { Reader } from '../input.js';

/** The two nightly files and their status, joined in `server/main.ts` (B, I). */
export interface Backups {
  ready(): Promise<FilesReady>;
  status(): Promise<BackupStatus>;
  run(file: NightlyFile): Promise<Result<void>>;
  release(attempt: PlainText): Promise<Result<void>>;
}

export interface RouteParts {
  readonly records: Records;
  readonly looks: Looks;
  readonly links: Links;
  readonly engine: Pick<Engine, 'check' | 'again' | 'stop'> & { readonly run: RunWork };
  readonly read: RunReading;
  readonly settings: SettingsService;
  readonly backups: Pick<Backups, 'status' | 'run' | 'release'>;
  readonly guard: Guard;
  /** From `server/main.ts` (J). */
  readonly observe_only: boolean;
  readonly log: (line: string) => void;
}

// --- one moment --------------------------------------------------------------------------------

/** Everything the questions and the offers are made from, of one moment. */
export interface Look {
  readonly view: RecordsView;
  readonly matches: MatchesAnswer;
  readonly input: PeopleInput;
  readonly world: World;
  /** What the chosen roles are called. In no record, so it is here beside them. */
  readonly role_name: RoleNameOf;
  /** The same after something was saved: the records as they are now, with the same files. */
  after(): Look;
}

export interface Looks {
  look(): Promise<Look>;
  /** For the links, which ask inside their change. Right after a `look`, with nothing between. */
  readonly left_holds: LeftHolds;
  /** Whom the People list shows. For the links, in the same way. */
  readonly listed: Listed;
}

export function createLooks(options: {
  readonly records: Pick<Records, 'view'>;
  readonly backups: Pick<Backups, 'ready' | 'status'>;
  readonly role_name: RoleNameOf;
  readonly now: () => Time;
}): Looks {
  const { records, backups, role_name, now } = options;
  type Outside = readonly [FilesReady, BackupStatus];
  let latest: Outside | null = null;
  const inputOf = (view: RecordsView, list: MatchesAnswer, [files, status]: Outside, at: Time) =>
    [view, list, files, status, at] as const;

  function present(outside: Outside): Look {
    const view = records.view();
    const at = now();
    const list = matches(view, at);
    const input = inputOf(view, list, outside, at);
    let world: World | null = null;
    return {
      view,
      matches: list,
      input,
      get world() {
        return (world ??= worldOf(...input));
      },
      role_name,
      after: () => present(outside),
    };
  }
  return {
    async look() {
      latest = await Promise.all([backups.ready(), backups.status()]);
      return present(latest);
    },
    left_holds: (view, about) => {
      const at = now();
      return latest && leftFor(inputOf(view, matches(view, at), latest, at), about);
    },
    listed: (view) => {
      // Before the first look nobody can say who is left out.
      if (!latest) return view.people;
      const at = now();
      const input = inputOf(view, matches(view, at), latest, at);
      return listed(worldOf(...input), questions(...input));
    },
  };
}

// --- one person --------------------------------------------------------------------------------

/** One person as the owner's own page of them is now. */
export interface Asked {
  readonly person: Person;
  readonly seen: Seen;
  readonly it: Situation;
  readonly offers: Offers;
}

export const no = (refusal: Refusal<RouteCode>): never => {
  throw new Refused(refusal);
};
export const changed = (seen: Seen | null) =>
  refuse('changed', { seen, account: null, is_on: null });

export function personIn({ view }: Look, id: PersonId): Person {
  return view.people.find((person) => person.id === id) ?? no(refuse('not_found'));
}

export function askedAbout(look: Look, id: PersonId): Asked {
  const person = personIn(look, id);
  return {
    person,
    seen: seenOfPerson(look.view, person),
    it: situationOf(look.world, person),
    get offers() {
      return offers(person, ...look.input);
    },
  };
}

/** Refuses a page that is out of date (E). */
export function refuseOld(asked: Pick<Asked, 'seen'>, seen: Seen): void {
  if (asked.seen !== seen) no(changed(asked.seen));
}

// --- what a request brought ----------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * CONTRACT: `server/http/input.ts` has no reader for a `request_id`. Only a UUID is one: the app
 * keeps IDs of its own in the same place, such as `keep:...`, and no browser may send those (D). It
 * is compared in lower case (7, "3.1 and 3.2 reviews").
 */
export const requestId: Reader<PlainText> = (value) =>
  typeof value === 'string' && UUID.test(value)
    ? (value.toLowerCase() as PlainText)
    : no(refuse('bad_request'));

/** The longest list in a body. A body is at most 64 KiB in any case. */
export const MOST = 2000;
