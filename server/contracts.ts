/**
 * Every shape that two server tasks share and the interface does not need (section 5 of
 * docs/rewrite/design/04-architecture.md): records, the outside, files, rules, and what the
 * finished parts call in each other. Types and two lists. No behaviour.
 *
 * What the interface needs too, the basics among it, is in `server/http/answers.ts`. How to read a
 * doc comment, and the rules for both files, stand there.
 *
 * Only the manager edits this file after task 0.2.
 */
import type { ClientFactory, MediaAPI, MediaItem } from './media.js';
import type { JellyfinAuthentication } from './jellyfin-auth.js';
import type {
  AccountId,
  BackupSettings,
  BackupStatus,
  CopyCounts,
  CopyEnd,
  CopyFacts,
  DiscordFound,
  DiscordId,
  FactsOf,
  FirstStart,
  FolderPair,
  HistoryId,
  HistoryLine,
  Keep,
  LeavableQuestion,
  LoginState,
  MatchesAnswer,
  MediaServer,
  MovePair,
  Named,
  Need,
  NewAccount,
  NoFacts,
  NoSecret,
  OffBy,
  Pair,
  PersonId,
  PlainText,
  PlanId,
  PlanSettings,
  Refusal,
  Secret,
  ServerAccountId,
  ServerId,
  Service,
  SettingName,
  Slot,
  StepAction,
  Switch,
  SwitchState,
  Time,
  TimeOfDay,
  TurnOffBecause,
  WaitsFor,
  WorkId,
  WorkKind,
} from './http/answers.js';
import type {
  FileReasonCode,
  HistoryCode,
  PassedOverCode,
  ReadingCode,
  RefusalCode,
  SharedCode,
  StartFailureCode,
  WorkCode,
} from './http/codes.js';

declare const brand: unique symbol;
declare const encrypted: unique symbol;
declare const proof: unique symbol;

// =============================================================================================
// Basics
// =============================================================================================

/** An `encrypted` column (C). Only `server/db/` makes and opens one. From 1.1. For 2.5. */
export type Encrypted<T> = Uint8Array & { readonly [encrypted]: T };

/**
 * A SHA-256 in hexadecimal: the fingerprint of a file, or of a policy that must not be stored (D,
 * I). From 1.2, 1.4 and 2.1. For 2.5 to 2.7.
 */
export type Fingerprint = PlainText;

/** An imported file in `/snapshots` (I). From 1.4. For 1.1 and 2.7. */
export type FileId = PlainText & { readonly [brand]: 'file' };

// --- results --------------------------------------------------------------------------------

/**
 * What a function returns when it may refuse. Known refusals are returned, not thrown. DECISION:
 * the design does not say how a module hands a code to its caller (E). From 1.1 to 1.6 and 2.1 to
 * 2.7. For 2.1 to 3.2.
 */
export type Result<T, C extends RefusalCode = RefusalCode> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly refusal: Refusal<C> };

/**
 * The error that stops the start (C). `server/startup.ts` reads `code` and never the text. From
 * 1.1, 1.6, 1.7 (`demo_folder_refused`) and 3.2. For 1.1.
 */
export interface StartFailure extends Error {
  readonly code: StartFailureCode;
}

// =============================================================================================
// Records (decision C)
// =============================================================================================

// --- settings --------------------------------------------------------------------------------

/**
 * One media server (C, E). `connected` needs all three. Everything else is `not_connected`: never
 * set up, never verified, half filled in, or disconnected, which erases the key and keeps the ID. A
 * server ID that is present is the only one accepted when connecting again. From 1.1. For 1.2, 1.4,
 * 1.6, 2.1 and 2.4.
 */
export type Connection<S extends MediaServer> =
  | {
      readonly state: 'connected';
      readonly url: PlainText;
      readonly key: Secret;
      readonly server_id: ServerId<S>;
    }
  | {
      readonly state: 'not_connected';
      readonly url: PlainText | null;
      readonly key: Secret | null;
      readonly server_id: ServerId<S> | null;
    };

/** A server that can be used (C, E). From 1.1. For 1.2, 1.4 and 2.4. */
export type Connected<S extends MediaServer> = Extract<Connection<S>, { state: 'connected' }>;

/**
 * `off` keeps the token and opens no connection (C, situations table). From 1.1. For 1.5 and 2.4.
 */
export interface DiscordConnection {
  readonly on: boolean;
  readonly token: Secret | null;
  readonly application_id: DiscordId | null;
  readonly server_id: DiscordId | null;
}

/**
 * The present connections, as the parts that talk to the outside need them (C, 5).
 * From 1.1. For 1.2, 1.4, 1.5, 2.1 and 2.4.
 */
export interface Connections {
  readonly jellyfin: Connection<'jellyfin'>;
  readonly emby: Connection<'emby'>;
  readonly discord: DiscordConnection;
}

/**
 * The rows of `settings` (C). The whole value is encrypted, so secrets may sit here.
 * From 1.1. Written by 1.6 (first sign-in) and 2.4. Read by 1.2, 1.4 to 1.6, 1.8, 2.1 to 2.8, 3.1.
 */
export interface SettingValues {
  /** `pending` until Jellyfin is paired. Its server ID is in `jellyfin`. */
  signin: { readonly state: 'pending' | 'configured' };
  jellyfin: Connection<'jellyfin'> & {
    readonly key_name: PlainText | null;
    readonly public_url: PlainText | null;
    readonly template_id: ServerAccountId<'jellyfin'> | null;
  };
  emby: Connection<'emby'>;
  discord: DiscordConnection;
  plans: PlanSettings;
  switches: Readonly<Record<Switch, SwitchState>>;
  backups: BackupSettings;
  folders: readonly FolderPair[];
  first_start: FirstStart;
}

// --- people, accounts and the owner's answers ------------------------------------------------

/**
 * `people` (C, F). From 1.1. Facts written by 2.1; `keep` and new people by 2.3.
 * For 1.8, 2.1 to 2.7, 3.1 and 3.2.
 */
export interface Person {
  readonly id: PersonId;
  /** Null for somebody who is not in Discord. */
  readonly discord_id: DiscordId | null;
  /** The Discord username, or the name the owner typed. */
  readonly name: PlainText;
  readonly nickname: PlainText | null;
  readonly display_name: PlainText | null;
  /** Null counts as a newcomer (H). */
  readonly joined_at: Time | null;
  readonly name_changed_at: Time | null;
  readonly in_server: boolean;
  /** The last roles read. Never a source of permission. */
  readonly roles: readonly DiscordId[];
  readonly keep: Keep;
  readonly plan: PlanId | null;
  /** The last plan before the present one, skipping "no plan". */
  readonly plan_was: PlanId | null;
  /**
   * A decrease was seen: when the plan last changed, the new plan allowed fewer accounts than
   * `plan_was` did at that moment. Set by 2.1 together with `plan`, `plan_was` and
   * `plan_changed_at`, and not touched when a plan's number is changed in Setup (F).
   */
  readonly plan_smaller: boolean;
  /**
   * The accounts that decrease left uncovered: those linked to the person at the moment it was
   * seen, on either server, in a slot above the new plan's number of that moment. Null whenever
   * `plan_smaller` is false, a baseline included; an empty list when the decrease left nothing
   * uncovered. Set by 2.1 in the same statement and never added to afterwards: an account made or
   * linked later, and a plan's number changed in Setup, add nothing to what a decrease can turn off
   * (F, "Smaller plan"). It only ever gets shorter. Whatever ends an account's link takes it off the
   * list in the same commit, so an account that is unlinked and linked again counts as linked
   * later. An account that the plan covers again leaves it for good, at the next complete reading
   * of Discord and in the Setup save that changes a plan's number.
   */
  readonly plan_smaller_accounts: readonly AccountId[] | null;
  /** Both change times are null at a baseline (F). */
  readonly plan_changed_at: Occasion | null;
  readonly qualifies: boolean;
  readonly qualifies_changed_at: Occasion | null;
  readonly ever_qualified: boolean;
  readonly created_at: Time;
  /** From the browser, only for a person the owner added by name; unique. Otherwise null. */
  readonly request_id: PlainText | null;
}

/** `accounts.linked_by` (C). From 0.2. For 1.1. */
export const LINKED_BY = ['owner', 'made'] as const;

/** One of them (C). From 2.3 and 2.5. For 1.1. */
export type LinkedBy = (typeof LINKED_BY)[number];

/** Linked with a slot, or not linked at all (C). From 1.1. For 1.8, 2.3 and 2.5. */
export type LinkState =
  | { readonly person_id: null; readonly slot: null; readonly linked_by: null }
  | { readonly person_id: PersonId; readonly slot: Slot; readonly linked_by: LinkedBy };

/**
 * Only an account that is off has a reason. Off with a null reason: somebody else did it (C). From
 * 1.1. For 1.8, 2.1, 2.2 and 2.6.
 */
export type OnState =
  | { readonly is_on: true; readonly off_by: null; readonly off_at: null }
  | { readonly is_on: false; readonly off_by: OffBy | null; readonly off_at: Time | null };

/** `accounts.copied_from`: the Emby server and account (C). From 1.4 and 2.7. For 1.1 and 1.8. */
export interface CopySource {
  readonly server_id: ServerId<'emby'>;
  readonly account_id: ServerAccountId<'emby'>;
}

/**
 * `accounts.copy_facts`: the last copy into this account (C). It names its Emby account too,
 * because a pair counts as copied by its own last copy, not by one from another account. It does
 * not fit where the interface's `CopyFacts` are asked for: `from` has to be left out. From 2.7. For
 * 1.1, 1.8 and 2.2.
 */
export type StoredCopy = Omit<CopyFacts, 'from'> & { readonly from: CopySource };

/**
 * The last clean copy: both values or neither (C). Only a Jellyfin account can have one. From 1.1.
 * For 1.8 and 2.7.
 */
export type CopiedState<S extends MediaServer = MediaServer> = S extends 'jellyfin'
  ? | {
        readonly copied_from: CopySource;
        readonly copied_at: Time;
        readonly copy_facts: StoredCopy;
      }
    | {
        readonly copied_from: null;
        readonly copied_at: null;
        readonly copy_facts: StoredCopy | null;
      }
  : { readonly copied_from: null; readonly copied_at: null; readonly copy_facts: null };

/**
 * `accounts` (C). From 1.1. Written by 2.1 (what was read), 2.3 (links), 2.5 to 2.7 (results).
 * For 1.8, 2.1 to 2.7, 3.1 and 3.2. Testing `server` narrows the IDs.
 */
export type AccountOn<S extends MediaServer> = {
  readonly id: AccountId<S>;
  readonly server: S;
  readonly server_id: ServerId<S>;
  readonly account_id: ServerAccountId<S>;
  readonly name: PlainText;
  /** Until this is set no login is sent or shown (C). */
  readonly set_up_at: Time | null;
  readonly protected: boolean;
  readonly last_seen_at: Time;
  readonly missing_since: Time | null;
} & LinkState &
  OnState &
  CopiedState<S>;

/**
 * Any account (C). Testing `server` narrows the IDs. From 1.1. For 1.8, 2.1 to 2.8, 3.1 and 3.2.
 */
export type Account = AccountOn<'emby'> | AccountOn<'jellyfin'>;

/**
 * `not_theirs`: a guess the owner said no to (C). From 1.1. Written by 2.3. For 2.2 and 2.3.
 * `account_id` here and in `logins` is our own `accounts.id`, not the server's ID.
 */
export interface NotTheirs {
  readonly account_id: AccountId;
  readonly person_id: PersonId;
}

/**
 * `answers`: the one stored "leave it" (C, F). The key is person, question and `fact`, so leaving
 * one stopped work does not take back the answer to another. It counts while `fact` equals the
 * present fact: the occasion, the plan, the baseline, the number allowed or the work ID, as text.
 * From 1.1. Written by 2.3. For 2.2 and 3.1.
 */
export interface LeftAnswer {
  readonly person_id: PersonId;
  readonly question: LeavableQuestion;
  readonly fact: PlainText;
  readonly at: Time;
}

/**
 * `readings` (C, F). From 1.1. Written by 2.1; 2.4 only erases, in the save that changes the Discord
 * server or a chosen role. For 2.1, 2.2, 2.4, 3.1 and 3.2.
 * The times are those of the last complete reading. `code` is null after a complete one,
 * and says why the latest attempt failed otherwise, so the last good facts keep their time.
 */
export interface Reading {
  readonly service: Service;
  /** What it was read with: server and chosen roles, as a fingerprint. Never a key. */
  readonly scope: Fingerprint | null;
  readonly started_at: Time | null;
  readonly finished_at: Time | null;
  /** Discord only: the first complete reading with these roles. */
  readonly baseline_at: Time | null;
  /** Discord only: the first complete reading of this server. */
  readonly first_at: Time | null;
  readonly code: ReadingCode | null;
}

// --- work and steps --------------------------------------------------------------------------

/** One value of `qualifies_changed_at` or `plan_changed_at` (F). From 2.1. For 1.1, 2.2 and 3.1. */
export type Occasion = Time & { readonly [brand]: 'occasion' };

/** What was asked for, by kind (D, E). From 2.3, 3.1 and 3.2. For 2.2 and 2.5 to 2.7. */
export interface WorkAsked {
  make: { readonly accounts: readonly NewAccount[] };
  move: { readonly pairs: readonly MovePair[] };
  copy: { readonly pairs: readonly Pair[] };
  end_emby: { readonly pairs: readonly Pair[] };
  /**
   * `plan`: automation, or the owner's answer to `lost_plan`. `free_ended`: the owner ended free
   * access, and only `keep` (2.3) writes it. Both leave the account with the `off_by` `plan`, so
   * that somebody who pays again becomes `qualifies_again`. `owner`: any other turn-off by hand.
   * The server decides, never the browser, and no `request_id` says it.
   */
  turn_off: { readonly accounts: readonly AccountId[]; readonly because: TurnOffBecause };
  turn_on: { readonly accounts: readonly AccountId[] };
  send_login: { readonly account: AccountId<'jellyfin'> };
}

/** `work.facts` (C, D). From 2.5 to 2.7. For 1.1, 2.2 and 3.2. */
export interface WorkFacts<K extends WorkKind> {
  readonly asked: WorkAsked[K];
  /**
   * The two files this work uses until it ends or the owner taps "Try again", which gives them up
   * (nothing is sent or unknown then); they are not removed meanwhile (I).
   */
  readonly files: { readonly history: FileId; readonly items: FileId } | null;
  /** End Emby only, set at the turn-off: what the next Emby file must differ from (D). */
  readonly next_file: {
    readonly turned_off_at: Time;
    readonly known: readonly Fingerprint[];
  } | null;
  /** When a read first failed; it is tried again for up to an hour (D). */
  readonly waiting_since: Time | null;
  /** Set when the work is stopped. Its code is also in the `code` column. */
  readonly stopped: Refusal<WorkCode> | null;
  /**
   * Why a step of this work stopped, at its check or by its result, from that moment until "Try
   * again". The first stop counts. The work ends with it as soon as no result is missing, also
   * after a restart, after "Leave it" and "Check": the app never tries again by itself (D; 7,
   * "2.6 reviews"). Not `stopped`, which is there only while the work is stopped, and which
   * "Leave it" writes over. Only the engine writes it.
   */
  readonly halted?: Refusal<WorkCode> | null;
}

type Origin =
  | { readonly by: 'automatic'; readonly occasion: Occasion }
  /** After "Try again" automatic work is the owner's and keeps its occasion (D). */
  | { readonly by: 'owner'; readonly occasion: Occasion | null };

/**
 * The state of work with the columns that belong to it (C, D). From 2.5 to 2.7. For 1.1, 2.2 and
 * 3.2.
 */
export type WorkProgress =
  | {
      readonly state: 'waiting';
      readonly waits_for: WaitsFor | null;
      readonly code: null;
      readonly finished_at: null;
    }
  | {
      readonly state: 'running' | 'checking';
      readonly waits_for: null;
      readonly code: null;
      readonly finished_at: null;
    }
  | {
      readonly state: 'done';
      readonly waits_for: null;
      readonly code: PassedOverCode | null;
      readonly finished_at: Time;
    }
  | {
      readonly state: 'stopped';
      readonly waits_for: null;
      readonly code: WorkCode;
      readonly finished_at: Time;
    };

/** Only automation makes held work (D). From 3.1. For 1.1, 2.2 and 3.2. */
export type HeldWork = {
  readonly by: 'automatic';
  readonly occasion: Occasion;
  readonly state: 'held';
  readonly waits_for: null;
  readonly code: null;
  readonly finished_at: null;
};

/**
 * `work` (C, D). From 1.1. Written by 2.3, 2.4, 2.5 to 2.7 and 3.1 through `RecordsChange`.
 * For 1.4 (files in use), 2.2, 2.3 and 3.2. Testing `kind` narrows the facts.
 */
export type WorkOf<K extends WorkKind> = {
  readonly id: WorkId;
  /** From the browser; for automatic work its kind and occasion together, made by `createWork`. */
  readonly request_id: PlainText;
  readonly person_id: PersonId;
  readonly kind: K;
  readonly facts: WorkFacts<K>;
  readonly created_at: Time;
} & ((Origin & WorkProgress) | HeldWork);

/** Any work (C, D). From 1.1. For 2.2 to 2.7, 3.1 and 3.2. */
export type Work = { [K in WorkKind]: WorkOf<K> }[WorkKind];

/**
 * `steps.target` by action: exactly what is written to (C, D). From 2.5 to 2.7. For 1.1 and 1.2.
 */
export interface StepTargets {
  make_account: {
    readonly server: 'jellyfin';
    readonly server_id: ServerId<'jellyfin'>;
    readonly slot: Slot;
    readonly name: PlainText;
  };
  apply_template: Target<'jellyfin'>;
  turn_off: Target;
  turn_on: Target;
  copy: { readonly from: Target<'emby'>; readonly to: Target<'jellyfin'> };
  send_login: MessageTarget;
  send_emby_off: MessageTarget;
}

/**
 * `steps.facts` by action: what is needed to recognise the result later (D). `item` is the place in
 * the list of `WorkAsked` that the step belongs to. From 2.5 to 2.7. For 1.1.
 */
interface StepFactShapes {
  make_account: {
    readonly item: number;
    /** The first complete list, after sending, that did not have the name. */
    readonly absent_at: Time | null;
    /**
     * The account this step made, written with `done`. The later steps of the work write to this
     * account and to no other: it is never looked for by its name.
     */
    readonly made: ServerAccountId<'jellyfin'> | null;
  };
  apply_template: { readonly item: number; readonly planned: PlannedTemplate | null };
  turn_off: SwitchFacts;
  turn_on: SwitchFacts;
  /** `done` means that the copy ended with its read-back; `copy.end` says whether it was clean. */
  copy: { readonly item: number; readonly copy: StoredCopy | null };
  send_login: { readonly item: number; readonly message_id: DiscordId | null };
  send_emby_off: { readonly item: number; readonly message_id: DiscordId | null };
}

/** The facts of each step, none with room for a login (D). From and for: as above. */
export type StepFacts = { [A in StepAction]: StepFactShapes[A] & NoSecret };

/** The facts of turning one account on or off (D). From 2.6 and 2.7. For 1.1, 2.2 and 3.2. */
export interface SwitchFacts {
  readonly item: number;
  readonly planned: PlannedSwitch | null;
  /** The value just read when the step ended as `changed`, set by `settleStep`; otherwise null. */
  readonly is_on: boolean | null;
}

/** The key of `steps` (C). From 2.5 to 2.7. For 1.1. */
export interface StepKey {
  readonly work_id: WorkId;
  readonly n: number;
  readonly attempt: number;
}

/**
 * The state of a step with the columns that belong to it (C, D). From 2.5 to 2.7. For 1.1, 2.2 and
 * 3.2.
 */
export type StepProgress<A extends StepAction = StepAction> =
  | {
      readonly state: 'waiting';
      readonly target: null;
      readonly code: null;
      readonly sent_at: null;
      readonly settled_at: null;
    }
  | {
      readonly state: 'sent';
      readonly target: StepTargets[A];
      readonly code: null;
      readonly sent_at: Time;
      readonly settled_at: null;
    }
  | {
      /** Without `sent_at` the account was already as wanted and nothing was sent. */
      readonly state: 'done';
      readonly target: StepTargets[A];
      readonly code: null;
      readonly sent_at: Time | null;
      readonly settled_at: Time;
    }
  | {
      readonly state: 'refused';
      readonly target: StepTargets[A];
      readonly code: RefusedCode;
      readonly sent_at: Time;
      readonly settled_at: Time;
    }
  | {
      readonly state: 'not_done';
      readonly target: StepTargets[A];
      readonly code: NotDoneCode;
      readonly sent_at: Time;
      readonly settled_at: Time;
    }
  | {
      readonly state: 'unknown';
      readonly target: StepTargets[A];
      readonly code: UnknownCode;
      readonly sent_at: Time;
      readonly settled_at: null;
    }
  | (A extends MessageAction ? MessageNotSent<A> : never);

/** The steps that are a private message (D, G). Nothing depends on them. From 2.5. For 1.1. */
export type MessageAction = Extract<StepAction, 'send_login' | 'send_emby_off'>;

/**
 * A message that a check refused, for example `not_a_member` (D, G). It is `not_done` without
 * `sent_at`, not `waiting`, so that no later pass sends it: only the owner sends again. From 2.5
 * and 2.7. For 1.1, 2.2 and 3.2.
 */
export interface MessageNotSent<A extends MessageAction = MessageAction> {
  readonly state: 'not_done';
  readonly target: StepTargets[A];
  readonly code: NotSentCode;
  readonly sent_at: null;
  readonly settled_at: Time;
}
/**
 * `steps` (C, D). From 1.1. Written by 2.5 to 2.7. For 2.2, 2.3 and 3.2. The row of a make also has
 * `encrypted: Encrypted<Login>`, the new login, until it moves to `logins`; `RecordsRead.stepLogin`
 * opens it.
 */
export type StepOf<A extends StepAction> = StepKey & {
  readonly action: A;
  readonly facts: StepFacts[A];
} & StepProgress<A>;

/** Any step (C, D). From 1.1. For 2.2, 2.3, 2.5 to 2.7 and 3.2. */
export type Step = { [A in StepAction]: StepOf<A> }[StepAction];

// --- logins, history, saved state ------------------------------------------------------------

/**
 * A new account's name and password (C). Only ever inside an `encrypted` column. From 2.5. For 1.1,
 * 1.2 and 1.5.
 */
export interface Login {
  readonly name: PlainText;
  readonly password: Secret;
}

/**
 * `logins` without the secret (C, G). From 1.1. Written by 2.5. For 2.2, 1.8 and 3.2.
 * The row itself also has `encrypted: Encrypted<Login>`; `RecordsRead.login` opens it.
 */
export interface KeptLogin {
  readonly account_id: AccountId<'jellyfin'>;
  readonly state: LoginState;
  readonly changed_at: Time;
}

/**
 * The only two reasons to delete a login (C). Showing one is not among them, and a sent message is
 * not enough: `message_id` is what Discord answered. From 2.5. For 1.1.
 */
export type LoginSettled =
  | {
      readonly how: 'delivered';
      readonly step: StepRef<'send_login'>;
      readonly message_id: DiscordId;
    }
  | { readonly how: 'received' };

/** A line to add. `server/db/` sets the ID and the time (C). From 2.1 and 2.3 to 2.7. For 1.1. */
export type NewHistoryLine = {
  [C in HistoryCode]: Pick<Extract<HistoryLine, { code: C }>, 'person_id' | 'code' | 'facts'>;
}[HistoryCode];

/** The names of `saved_state` (C). From 1.4. For 1.1. */
export const SAVED_STATE_NAMES = ['emby_history', 'jellyfin_backup'] as const;

/** One of them (C). From 1.4. For 1.1. */
export type SavedStateName = (typeof SAVED_STATE_NAMES)[number];

/**
 * The state object of one carried backup class, encrypted in one row (C, I).
 * From 1.1. For 1.4, which owns the type `T`.
 */
export interface SavedState<T> {
  load(): T | null;
  save(state: T): void;
}

// --- the records module ----------------------------------------------------------------------

/**
 * Everything the pure functions of People look at, read in one moment (1, F, H). No secret.
 * From 1.1. For 1.8, 2.2, 2.3, 3.1 and 3.2.
 */
export interface RecordsView {
  readonly settings: Pick<SettingValues, 'plans' | 'switches'> & {
    readonly jellyfin: {
      readonly connected: boolean;
      /** Usable here means chosen, on and not missing. The gate finds anything else (H). */
      readonly template_id: ServerAccountId<'jellyfin'> | null;
      /**
       * The template as it was chosen, usable or not. It is protected by this ID, also while it is
       * off or missing, and it tells `template_unusable` from `no_template` (H).
       */
      readonly chosen_template_id: ServerAccountId<'jellyfin'> | null;
    };
    readonly emby: { readonly connected: boolean };
    readonly discord: { readonly on: boolean; readonly server_id: DiscordId | null };
  };
  readonly people: readonly Person[];
  readonly accounts: readonly Account[];
  readonly not_theirs: readonly NotTheirs[];
  readonly answers: readonly LeftAnswer[];
  readonly readings: Readonly<Record<Service, Reading | null>>;
  readonly work: readonly Work[];
  readonly steps: readonly Step[];
  readonly logins: readonly KeptLogin[];
}

/**
 * Reading the records (C). From 1.1. For every task that does so: 1.2, 1.4 to 1.6, 2.1 to 2.8, 3.1
 * and 3.2.
 */
export interface RecordsRead {
  setting<N extends SettingName>(name: N): SettingValues[N];
  connections(): Connections;
  view(): RecordsView;
  person(id: PersonId): Person | null;
  account<S extends MediaServer>(id: AccountId<S>): Extract<Account, { server: S }> | null;
  work(id: WorkId): Work | null;
  steps(id: WorkId): readonly Step[];
  /** Opens a kept login: only to send it or to show it (C). */
  login(id: AccountId<'jellyfin'>): Login | null;
  /** Opens the login of a make that is not settled: only to prove the account (D). */
  stepLogin(step: StepKey): Login | null;
  /** Newest first (E). `find` is looked for in names. */
  history(query: {
    readonly before: HistoryId | null;
    readonly person_id: PersonId | null;
    readonly find: PlainText | null;
    readonly limit: number;
  }): readonly HistoryLine[];
}

/** The only work that automation may make (F, "Never automatic"). From 3.1. For 1.1. */
export type AutomaticKind = Extract<WorkKind, 'make' | 'turn_off'>;

/**
 * Work to create (D, F). Automatic work brings no `request_id`: `createWork` makes it of the kind
 * and the occasion together. From 2.3, 3.1 and 3.2. For 1.1.
 */
export type NewWork = {
  [K in WorkKind]: {
    readonly person_id: PersonId;
    readonly kind: K;
    readonly asked: WorkAsked[K];
  } & (
    | { readonly by: 'owner'; readonly request_id: PlainText }
    | (K extends AutomaticKind
        ? { readonly by: 'automatic'; readonly occasion: Occasion; readonly held: boolean }
        : never)
  );
}[WorkKind];

/**
 * What `createWork` did (D). Only `created` made a row. `different_request`: this `request_id` was
 * used for other content. `busy`: the person has open work, which is `waiting`, `running` or
 * `checking`, except held work and a waiting last copy. When work is `created`, `createWork` also
 * ends that person's held work, in the same transaction: `stopped_by_owner` when the owner asks,
 * `changed` when automation does so for a newer fact. It adds the `work_ended` line of that work
 * itself, the one exception to "each writer adds its own" (C, "Who writes what").
 * `observe_only`: an observe-only start refuses all new work here, as the last line behind the
 * routes (J), and saves nothing. From 1.1. For 2.3, 3.1 and 3.2.
 */
export type CreatedWork =
  | { readonly how: 'created'; readonly work: Work }
  | { readonly how: 'same_request'; readonly work: Work }
  | { readonly how: 'same_occasion'; readonly work: Work }
  | { readonly how: 'different_request'; readonly work: Work }
  | { readonly how: 'busy'; readonly work: Work }
  | { readonly how: 'observe_only' };

/**
 * How work ends (D, F). `done` with a code is passed over: automatic work that has sent nothing,
 * whether it is held, waiting, or running before its first step was sent. From 2.3 to 2.7 and 3.1.
 * For 1.1.
 */
export type WorkEnd =
  | { readonly state: 'done'; readonly code: PassedOverCode | null }
  | { readonly state: 'stopped'; readonly refusal: Refusal<WorkCode> };

/**
 * What a reading may write on a person, and what only the owner's answer may (C). From 2.1. For
 * 1.1.
 */
export type PersonRead = Omit<Person, 'id' | 'keep' | 'created_at' | 'request_id'>;

/**
 * What a reading may write on an account (C, F). It cannot link and cannot name a reason: seen on
 * clears `off_by`, seen off leaves it as it is. From 2.1. For 1.1.
 */
export type AccountRead<S extends MediaServer = MediaServer> = S extends MediaServer
  ? Pick<
      AccountOn<S>,
      'server' | 'server_id' | 'account_id' | 'name' | 'protected' | 'last_seen_at'
    > & { readonly missing_since: Time | null; readonly is_on: boolean }
  : never;

/**
 * The writes, inside one transaction (C, "Who writes what"). Each caller adds its own history line
 * in the same transaction; `createWork` alone adds one itself. From 1.1. For the tasks named at
 * each group.
 */
export interface RecordsChange extends RecordsRead {
  /** 1.6 (first sign-in) and 2.4. */
  saveSetting<N extends Exclude<SettingName, 'first_start'>>(
    name: N,
    value: SettingValues[N],
  ): void;

  /** 2.1. `readPerson` and `readAccount` add the row if it is new. */
  readPerson(person: PersonRead & { readonly discord_id: DiscordId }): PersonId;
  readAccount(account: AccountRead): AccountId;
  saveReading(reading: Reading): void;

  /**
   * 2.3, the owner's answers. Somebody added here is not in Discord and gets `free`. A repeated
   * `request_id` adds nobody and names the person it added the first time; with another name it is
   * `different_request`. It is null for "not in Discord", which adds a person for each account.
   */
  addPerson(
    name: PlainText,
    request_id: PlainText | null,
  ): {
    readonly how: 'added' | 'same_request' | 'different_request';
    readonly person: PersonId;
  };
  setKeep(id: PersonId, keep: Keep): void;
  /**
   * Sets `linked_by` to `owner`, and `set_up_at` because the account already works (C). The one
   * exception: an account that still has a kept login and was never set up keeps `set_up_at`
   * empty, because it was made here and has no template yet.
   *
   * Refused, as the last line behind the routes (2.3 looks first and answers `busy`): a slot that
   * an open make of that person names, and any account whose server and name, letter case
   * folded, are those of the target of an open make, whoever the person. A make is open from its
   * request until its step is `done` or its work ends.
   */
  linkAccount(id: AccountId, person: PersonId, slot: Slot): void;
  unlinkAccount(id: AccountId): void;
  addNotTheirs(row: NotTheirs): void;
  /** Adds a row. The same person, question and fact again only gets the new time. */
  saveAnswer(answer: LeftAnswer): void;

  /** 2.3, 2.4, 2.5 and 3.1. */
  createWork(work: NewWork): CreatedWork;
  endWork(id: WorkId, end: WorkEnd): void;

  /**
   * 2.5 to 2.7. `waiting` also opens stopped work again; its code and end time are cleared.
   * Refused: automatic work that the owner stopped or overrode, and work that has a step
   * `unknown` (a message excepted), which is settled first, in the same change.
   */
  moveWork(id: WorkId, to: Extract<WorkProgress, { finished_at: null }>): void;
  /** "Try again": from here the work is the owner's (D). */
  takeOverWork(id: WorkId): void;
  saveWorkFacts<K extends WorkKind>(
    id: WorkId,
    facts: Partial<Omit<WorkFacts<K>, 'stopped'>>,
  ): void;
  addStep<A extends StepAction>(key: StepKey, action: A, facts: StepFacts[A]): void;
  /** The commit before sending. A make cannot be marked without its login (D). */
  markSent<A extends StepAction>(step: {
    readonly key: StepKey;
    readonly action: A;
    readonly target: StepTargets[A];
    readonly facts: StepFacts[A];
    readonly login: A extends 'make_account' ? Login : null;
  }): StepRef<A>;
  /**
   * Only for a step that is `sent` or `unknown`, or `already` as wanted. One that is `unknown`
   * cannot become `refused`; no type sees that, so 1.1 checks it. After `changed` it also writes
   * `is_on` into the facts of the step. `already` means that the account was as wanted and no
   * request was sent (D). The step is `done` without `sent_at`, and `off_by` stays untouched: this
   * work did not turn it off. Only turning on and off can end so, and only when `A` is named,
   * because the key does not tell the action.
   *
   * Only the process that sent a step can settle it as `refused`, or as `already` after `sent`.
   * A make that becomes `done` is taken over with `adoptMadeAccount` in the same change, or the
   * commit is refused. Work is never ended while a step of it is `sent`.
   */
  settleStep<A extends StepAction>(
    key: StepKey,
    outcome:
      | Sent<Outcome<StepFacts[A]>>
      | ([A] extends ['turn_on' | 'turn_off']
          ? { readonly state: 'already'; readonly target: StepTargets[A] }
          : never),
  ): void;
  /**
   * The step is `waiting` again, as one that was never sent (D). `because` is the answer that says
   * so, passed on as it came: a result that is unknown or done does not fit, since that would allow
   * a second send (4.1, 6). The reference of this very commit does not outlive the process, so
   * nothing is put back after a restart. 1.1 accepts only a step that is `sent`: every other state
   * is refused, `unknown` above all. One answer is written by hand: after `openTransfer` refused,
   * and only then, 2.7 passes `{ state: 'not_sent', refusal }` with that refusal, since nothing was
   * sent.
   */
  putBack(step: StepRef, because: NothingSent): void;
  /**
   * A check refused a message. Only for a step that is `waiting`, so after `not_sent` first
   * `putBack`, in the same transaction. See `MessageNotSent`.
   */
  refuseMessage<A extends MessageAction>(
    key: StepKey,
    target: StepTargets[A],
    refusal: Refusal<NotSentCode>,
  ): void;
  saveStepFacts<A extends StepAction>(key: StepKey, facts: StepFacts[A]): void;
  /**
   * The account is known (D): writes or updates its row (`linked_by` = `made`, `set_up_at` empty),
   * and moves the login from the step to `logins` as `held`. The slot is that of the step's target
   * and the person that of its work, so neither can be named here and differ.
   */
  adoptMadeAccount(step: StepKey, made: Target<'jellyfin'>): AccountId<'jellyfin'>;
  setAccountSetUp(id: AccountId<'jellyfin'>, at: Time): void;
  setAccountOn(id: AccountId, on: OnState): void;
  /** Sets `copied_from` and `copied_at` too, only if `end` is `clean`. Nothing else sets them. */
  saveCopy(id: AccountId<'jellyfin'>, copy: StoredCopy): void;
  setLoginState(id: AccountId<'jellyfin'>, state: LoginState): void;
  deleteLogin(id: AccountId<'jellyfin'>, settled: LoginSettled): void;

  /** Every writer. */
  addHistory(line: NewHistoryLine): void;

  /**
   * 2.4 and 2.8. Removes the server ID, its accounts, their links and logins, from our database
   * only (E). Refused while connected, or with open work or a waiting last copy.
   */
  forgetServer<S extends MediaServer>(
    server: S,
    id: ServerId<S>,
  ): Result<{ readonly accounts: number }, 'still_connected' | 'busy' | 'wrong_server'>;
}

/**
 * The records module, `server/db/` (1, C). The only code that touches the database.
 * From 1.1. For 1.4 to 1.6, 2.1 to 2.8, 3.1 and 3.2.
 */
export interface Records extends RecordsRead {
  /**
   * One transaction, saved whole or not at all. `write` does not wait for anything, because SQLite
   * commits when it returns. The type stops only a function that plainly returns a promise. One
   * that returns a promise through a helper, or a list that holds one, is rolled back and refused
   * at run time, and the object it was given refuses every call once the transaction is over (C);
   * 1.1 has a test for both. An async function started with `void` cannot be seen: what it did
   * before its first `await` is saved, the rest is refused.
   *
   * The first error thrown by any function of the change ends the change, also when the caller
   * catches it: nothing of it is saved and `change` throws that error. So look first and answer
   * with a code; never try a write to see whether it is refused, and never put a list of answers
   * into one change (one change for each row).
   */
  change<T>(write: (records: RecordsChange) => T extends PromiseLike<unknown> ? never : T): T;
  savedState<T>(name: SavedStateName): SavedState<T>;
  /** Imported files that open work still uses (I). */
  filesInUse(): ReadonlySet<FileId>;
  close(): void;
}

/**
 * Opens the records in the data folder: creates or upgrades the database, and reads the old
 * connections once (C). It fails with a `StartFailure`. `observe_only` is given by `server/main.ts`
 * (J) and has no default: in such a start `createWork` refuses all new work with `observe_only`.
 * It returns a promise so that files can be copied (section 7, "0.2b last round").
 * Demo mode opens its records only in a folder that `claimDemoFolder` of `server/demo.ts` has
 * accepted; that function alone says whether a demo may use a folder, and this one does not ask.
 * From 1.1. For 2.8 and 3.2.
 */
export type OpenRecords = (options: {
  readonly data_dir: PlainText;
  readonly observe_only: boolean;
  /**
   * Called once, when the folder is held for this process alone and before anything else in it is
   * read, written or removed. What it throws ends the opening, and the folder is free again. Here
   * `server/main.ts` decides whether the folder is a demo's (7, "One process per data folder"): done
   * before the folder is held, a demo and a real first start at the same moment could both pass.
   * It answers at once: `undefined` and not `void`, so that an `async` function, whose refusal would
   * come after the records are open, is no value of it.
   */
  readonly once_held?: () => undefined;
}) => Promise<Records>;

// =============================================================================================
// Outside (decisions D and G, safeguards 3 to 9)
// =============================================================================================

/**
 * Exactly one account. All four are compared with a fresh read before a write (4.1, 7). From 2.5 to
 * 2.7. For 1.2, 1.3 and 1.5.
 */
export type Target<S extends MediaServer = MediaServer> = S extends MediaServer
  ? {
      readonly server: S;
      readonly server_id: ServerId<S>;
      readonly account_id: ServerAccountId<S>;
      readonly name: PlainText;
    }
  : never;

/**
 * The two proofs, `NameFree` and `StepRef`, are classes that exist for the compiler only. Their
 * private field cannot be copied, so `{ ...step, attempt: 2 }` is no proof any more. Neither class
 * is exported, only its type. Each is made in one place (section 5, the homes of casts), with
 * `as unknown as`, because a plain cast does not always compile.
 */
declare abstract class ReadAsFree {
  private readonly [proof]: 'name_free';
  readonly name: PlainText;
  readonly server_id: ServerId<'jellyfin'>;
  readonly read_at: Time;
  readonly known: ReadonlySet<ServerAccountId<'jellyfin'>>;
}
declare abstract class CommittedStep<A extends StepAction> implements StepKey {
  private readonly [proof]: 'sent';
  readonly work_id: WorkId;
  readonly n: number;
  readonly attempt: number;
  readonly action: A;
  readonly target: StepTargets[A];
}

/**
 * Proof that a name was free in complete, fresh lists (4.1, 7). Only the gate can make one.
 * `known` are the Jellyfin accounts of that list: an ID among them is `account_not_new` (D).
 * From 1.2. For 2.5 and 2.7.
 */
export type NameFree = ReadAsFree;

/**
 * A step that is committed as `sent` (4.1, 6). Only `RecordsChange.markSent` can make one, and
 * every function that writes outside asks for one, so a call without a record does not compile. It
 * carries the target it was committed for, which is the only target of the write: a copy with
 * another target, work ID or attempt is not a `StepRef`.
 * From 1.1. For 1.2, 1.3, 1.5 and 2.5 to 2.7.
 */
export type StepRef<A extends StepAction = StepAction> = CommittedStep<A>;

/** The code of a clear no (D): 401 or 403 from a media server, or Discord cannot message them. */
export type RefusedCode = Extract<WorkCode, 'media_refused' | 'message_refused'>;
/**
 * Why it is certain that the result is not what was sent (D). `no_effect`: a later read shows that
 * the request did nothing. `changed`: it shows neither what was sent nor what was there before.
 * `name_appeared`: only for a make.
 */
export type NotDoneCode = Extract<WorkCode, 'no_effect' | 'changed' | 'name_appeared'>;
/** Why a result is not known (D). `account_not_new`: only for a make. */
export type UnknownCode = Extract<
  WorkCode,
  'result_unknown' | 'media_offline' | 'discord_offline' | 'account_not_new'
>;
/**
 * With `changed`, the on/off value as just read is always there (D). `refuse('changed', ...)` does
 * not fit, because elsewhere `is_on` may be null. So 1.2 writes this one refusal out by hand,
 * `{ code: 'changed', facts: { seen, account, is_on } }`, and that needs no cast.
 */
export type NotDone<N extends NotDoneCode = NotDoneCode> = N extends 'changed'
  ? {
      readonly code: 'changed';
      readonly facts: FactsOf<'changed'> & { readonly is_on: boolean };
    }
  : Refusal<N>;

/**
 * Why a check refused before anything was sent (D, G). A code that only a result can have, such as
 * `result_unknown`, is not among them. From 1.2, 1.5, 2.5 and 2.7. For 1.1 and 2.5 to 2.7.
 */
export type NotSentCode = SharedCode;

/**
 * What one request showed (D). Anything unclear is `unknown`.
 * `not_sent` is not a state of a step. The gate reads once more after `sent` is committed
 * and may refuse then, for example because the account is protected by now. The step goes back to
 * `waiting` (`putBack`), then as in step 1 of D: a failed read is repeated for up to an hour,
 * automatic work whose reason is gone is passed over, and otherwise the work stops with this code.
 * From 1.2, 1.3 and 1.5. For 2.5 to 2.7.
 */
export type Outcome<
  T = NoFacts,
  R extends RefusedCode = RefusedCode,
  N extends NotDoneCode = NotDoneCode,
  U extends UnknownCode = UnknownCode,
> =
  | { readonly state: 'done'; readonly value: T }
  | { readonly state: 'refused'; readonly refusal: Refusal<R> }
  | { readonly state: 'not_done'; readonly refusal: NotDone<N> }
  | { readonly state: 'unknown'; readonly refusal: Refusal<U> }
  | { readonly state: 'not_sent'; readonly refusal: Refusal<NotSentCode> };

/**
 * The only answers after which a step goes back to `waiting` (D): it is certain that nothing was
 * sent. `nothing_sent` is that answer of a copy. From 1.2, 1.3 and 1.5. For 1.1 and 2.5 to 2.7.
 */
export type NothingSent =
  Extract<Outcome, { state: 'not_sent' }> | Extract<TransferResult, { state: 'nothing_sent' }>;

/** The result of a request that was sent (D). From 1.2, 1.3 and 1.5. For 1.1 and 2.5 to 2.7. */
export type Sent<O extends { readonly state: string }> = Exclude<O, { state: 'not_sent' }>;

/**
 * What settling an unknown result by reading may answer (D): `done`, `not_done`, or it stays
 * `unknown`. Never "not sent" and never `refused`: a read that failed says nothing about the
 * request, so nothing is sent again (4.1, 6). From 1.2 and 1.3. For 1.1 and 2.5 to 2.7.
 */
export type Settled<O extends { readonly state: string }> = Exclude<
  O,
  { state: 'not_sent' | 'refused' | 'nothing_sent' }
>;
/** What making an account showed (D). From 1.2. For 2.5 and 2.7. */
export type MakeOutcome = Outcome<
  Target<'jellyfin'>,
  'media_refused',
  'no_effect' | 'name_appeared',
  'result_unknown' | 'media_offline' | 'account_not_new'
>;
/**
 * What turning on or off, or applying the template, showed (D). If `is_on` is as wanted although
 * something else is `changed`, the on/off write itself did not fail. Trying again is safe, because
 * a step always reads first. From 1.2. For 2.5 to 2.7.
 */
export type AccountOutcome = Outcome<
  NoFacts,
  'media_refused',
  'no_effect' | 'changed',
  'result_unknown' | 'media_offline'
>;

/** One account as it was just read (D). From 1.2. For 2.1, 2.4 and 2.5 to 2.7. */
export interface ReadAccount<S extends MediaServer = MediaServer> {
  readonly account_id: ServerAccountId<S>;
  readonly name: PlainText;
  /**
   * Null: the server's answer had no on/off flag. Such an account is protected, and nothing is
   * concluded from it: a reading keeps what it knew and writes no line about on or off.
   */
  readonly is_on: boolean | null;
  /** An administrator, the template, or no administrator flag (4.1, 8). */
  readonly protected: boolean;
  /** On, not an administrator, with a permission set. Always false on Emby. */
  readonly usable_as_template: boolean;
}

/**
 * One reading of an account list (D, F). A list that is not whole holds no accounts, so nothing can
 * be concluded from it. From 1.2. For 2.1, 2.4, 2.5 and 3.1.
 */
export type AccountList<S extends MediaServer = MediaServer> = S extends MediaServer
  ? | {
        readonly whole: true;
        readonly server: S;
        readonly server_id: ServerId<S>;
        readonly read_at: Time;
        readonly accounts: readonly ReadAccount<S>[];
      }
    | {
        readonly whole: false;
        readonly server: S;
        readonly read_at: Time;
        readonly refusal: Refusal<
          'not_connected' | 'media_offline' | 'media_refused' | 'wrong_server' | 'unexpected'
        >;
      }
  : never;

/**
 * What the gate will send, kept with the step to recognise the result (D). No policy is stored.
 * From 1.2. For 1.1, 2.5 and 2.6.
 */
export interface PlannedSwitch {
  readonly before: Fingerprint;
  readonly after: Fingerprint;
}

/** The same for a template (D). From 1.2. For 1.1, 2.5 and 2.7. */
export interface PlannedTemplate {
  readonly template_id: ServerAccountId<'jellyfin'>;
  /** Each is of permissions, configuration and home screen layout together. */
  readonly before: Fingerprint;
  readonly after: Fingerprint;
}

/**
 * The only marks a copy may send (4.1, 3): set, never cleared. An alias and not an interface, so
 * that a `TransferClient` fits the carried write loop. That loop's own type is wider, so the gate
 * also refuses anything else before it sends. From 1.3. For 1.2.
 */
export type MarksToAdd = { readonly Played?: true; readonly IsFavorite?: true };

/** Reads the flags of matched titles, for settling a copy (D). From 1.2. For 1.3. */
export interface TransferReader {
  readonly target: Target<'jellyfin'>;
  destinationItems: NonNullable<MediaAPI['destinationItems']>;
}

/**
 * The narrow client that the gate gives to transfer (4.1, 1 and 3). It is bound to one account and
 * refuses any other. The method names are those of `MediaAPI`, because the carried write loop calls
 * them. From 1.2. For 1.3.
 */
export interface TransferClient extends TransferReader {
  migrationCapabilities: NonNullable<MediaAPI['migrationCapabilities']>;
  /**
   * An error of the server comes through as the carried client threw it (`MediaError` with its
   * `statusCode`, `CatalogChangedError`). When the gate's own check before the write refuses, it
   * throws a `GateRefused`, and nothing was sent for that title.
   */
  updateUserData(userId: string, itemId: string, marks: MarksToAdd): Promise<void>;
  /**
   * Re-reads the server, the account, its protection and its whole permissions, and compares them
   * with what they were when this client was given out. Before the first write and every 100 (4.1).
   */
  recheck(): Promise<Result<void, WorkCode>>;
}

/**
 * Thrown by the narrow client when the gate's own check before a write refuses (4.1, 3): the
 * refusal says why, as `recheck` would have. From 1.2. For 1.3.
 */
export interface GateRefused extends Error {
  readonly refusal: Refusal<WorkCode>;
}

/** The refusals of a gate read (D, E). From 1.2. For 2.1 and 2.4 to 2.7. */
export type GateCode = Extract<
  SharedCode,
  | 'not_connected'
  | 'media_offline'
  | 'media_refused'
  | 'wrong_server'
  | 'account_missing'
  | 'changed'
  | 'protected_account'
  | 'no_template'
  | 'template_unusable'
  | 'unexpected'
>;

/**
 * The media gate (1, D, 4.1): the only code that can change Emby or Jellyfin. Every write re-reads
 * its target first and refuses a protected or changed one.
 * DECISION: the design names what the gate does, not its functions.
 * From 1.2. For 2.1, 2.4 and 2.5 to 2.7.
 */
export interface MediaGate {
  /**
   * Reads the server ID behind an address and key that are not saved yet (E). With `expected`, the
   * ID of the server that is saved, the server's public information is read first, without the
   * key, and the key is sent only when the ID there is that one: a saved key never reaches another
   * server (`wrong_server`). Without it the key goes to the address the owner just typed.
   */
  identify<S extends MediaServer>(
    server: S,
    url: PlainText,
    key: Secret,
    expected?: ServerId<S> | null,
  ): Promise<
    Result<ServerId<S>, 'media_offline' | 'media_refused' | 'unexpected' | 'wrong_server'>
  >;
  accounts<S extends MediaServer>(server: S): Promise<AccountList<S>>;
  /**
   * The accounts of a server that is not saved yet, read with the address and key just typed (E):
   * first setup lists the possible templates from it. It reads and never writes. For 1.6.
   */
  accountsAt<S extends MediaServer>(
    server: S,
    url: PlainText,
    key: Secret,
  ): Promise<AccountList<S>>;
  account<S extends MediaServer>(target: Target<S>): Promise<Result<ReadAccount<S>, GateCode>>;
  /** The one small read of both folder lists, for `proposePaths` (B). */
  folders(): Promise<Result<{ readonly emby: unknown; readonly jellyfin: unknown }, GateCode>>;

  /** Checks the name rule, then a fresh complete list of Jellyfin, and of Emby if asked (D, F). */
  nameFree(
    slot: Slot,
    name: PlainText,
    emby_too: boolean,
  ): Promise<Result<NameFree, GateCode | 'name_taken' | 'name_not_valid'>>;
  makeAccount(step: StepRef<'make_account'>, free: NameFree, login: Login): Promise<MakeOutcome>;
  /** Reads the list and signs in once. Only a 401 says it is not ours (D). */
  settleMake(
    target: StepTargets['make_account'],
    login: Login,
    sent_at: Time,
    absent_at: Time | null,
  ): Promise<{ readonly outcome: Settled<MakeOutcome>; readonly absent_at: Time | null }>;

  planTemplate(target: Target<'jellyfin'>): Promise<Result<PlannedTemplate, GateCode>>;
  applyTemplate(step: StepRef<'apply_template'>, planned: PlannedTemplate): Promise<AccountOutcome>;
  /**
   * `sent_at`: "nothing of it is there" is `no_effect` only five minutes after sending; before
   * that it stays `unknown`, because a request that waited inside the server may still land (D).
   */
  settleTemplate(
    target: Target<'jellyfin'>,
    planned: PlannedTemplate,
    sent_at: Time,
  ): Promise<Settled<AccountOutcome>>;

  /** `already`: the account is as wanted and gets no write. See `settleStep`. */
  planSwitch(
    target: Target,
    on: boolean,
  ): Promise<Result<PlannedSwitch | { readonly already: true }, GateCode>>;
  /**
   * `already`: somebody else switched the account as wanted between the plan and this call. No
   * request goes out, and the answer goes to `settleStep` as it came (D).
   */
  switchAccount(
    step: StepRef<'turn_on' | 'turn_off'>,
    planned: PlannedSwitch,
  ): Promise<AccountOutcome | { readonly state: 'already'; readonly target: Target }>;
  /** `sent_at`: "as it was before" is `no_effect` only five minutes after sending (D). */
  settleSwitch(
    target: Target,
    planned: PlannedSwitch,
    sent_at: Time,
  ): Promise<Settled<AccountOutcome>>;

  /**
   * Whether Jellyfin can change single marks safely (D). It needs no step and no account, so a move
   * asks before it makes anything.
   */
  marksSafe(): Promise<Result<void, GateCode | 'marks_not_safe'>>;
  /**
   * The client for `step.target.to`. A target that is off is `jellyfin_not_ready` with
   * `jellyfin_off`. `may_be_off` only for the last copy after End Emby (D).
   */
  openTransfer(
    step: StepRef<'copy'>,
    may_be_off: boolean,
  ): Promise<Result<TransferClient, GateCode | 'jellyfin_not_ready'>>;
  openTransferReader(target: Target<'jellyfin'>): Promise<Result<TransferReader, GateCode>>;
  /** Stops the gate when the app closes: requests that are still out are ended. For 3.2. */
  close(): void;
}

/**
 * One copy (D; 4.1, 3 and 7). Every field is required: no safety value has a default. Before the
 * first write transfer compares `history.from` and `client.target` with both sides of
 * `step.target`. If one differs it sends nothing: `nothing_sent` with `changed`. No type can see
 * that; 1.3 has a test for it.
 * From 2.7. For 1.3.
 */
export interface TransferRequest {
  readonly step: StepRef<'copy'>;
  readonly client: TransferClient;
  readonly history: EmbyHistory;
  readonly items: JellyfinItems;
  readonly folders: readonly FolderPair[];
  /** Read before the first write and every 100: both links are still as they were. */
  readonly still_linked: () => Result<void, 'changed'>;
  /**
   * No new write starts (D). The owner stopped the copy, or the app is closing. Transfer cannot
   * tell which, and answers `stopped_by_owner`. On closing, 2.7 throws that result away and the
   * step stays `sent`, so the next start settles it by reading.
   */
  readonly stop: AbortSignal;
}

/** The second read, compared with what was meant (4.1, 3). In titles. From 1.3. For 2.7. */
export interface ReadBack {
  readonly at: Time;
  readonly there: number;
  readonly missing: number;
  readonly different: number;
}

/**
 * The result of a copy (C, D). `nothing_sent` is certain that no write was sent. Every other result
 * has its read-back; if that read failed, `read_back` is null and the end is `result_unknown`.
 * From 1.3. For 2.7.
 */
export type TransferResult =
  | {
      readonly state: 'nothing_sent';
      readonly refusal: Refusal<NotSentCode | 'library_changed' | 'stopped_by_owner'>;
    }
  | {
      readonly state: 'ended';
      readonly end: Exclude<CopyEnd, 'result_unknown'>;
      readonly counts: CopyCounts;
      /** Titles with a mark in the Emby file. Zero is an empty history, which is clean (C). */
      readonly history_entries: number;
      readonly read_back: ReadBack;
    }
  | {
      readonly state: 'ended';
      readonly end: 'result_unknown';
      readonly counts: CopyCounts;
      readonly history_entries: number;
      readonly read_back: null;
    };

/** `server/transfer.ts` (1). From 1.3. For 2.7. */
export interface Transfer {
  copy(request: TransferRequest): Promise<TransferResult>;
  /**
   * Settles a copy whose end is not known, by reading only. It never continues writing (D).
   * `target` is that of the recorded step. As before a first write, transfer compares
   * `history.from` and `client.target` with both sides of it, and refuses with the same `changed`
   * if one differs; 1.3 has a test. Such a refusal says nothing about the copy: the step stays
   * `unknown` and is never put back. So it is not `nothing_sent`.
   */
  settle(
    request: Pick<TransferRequest, 'history' | 'items' | 'folders' | 'stop'> & {
      readonly target: StepTargets['copy'];
      readonly client: TransferReader;
    },
  ): Promise<Result<Settled<TransferResult>, 'changed'>>;
}

// --- Discord ---------------------------------------------------------------------------------

/** One human member (G, F). From 1.5. For 2.1, 2.5, 2.6 and 3.1. */
export interface DiscordMember {
  readonly discord_id: DiscordId;
  readonly name: PlainText;
  readonly nickname: PlainText | null;
  readonly display_name: PlainText | null;
  readonly joined_at: Time | null;
  readonly roles: readonly DiscordId[];
}

/**
 * One reading of the member list (F). Only `whole` holds members. `partial` is every list that is
 * not whole, also one that could not be read at all. A count that does not fit is
 * `discord_offline`. From 1.5. For 2.1.
 */
export type DiscordReading =
  | {
      readonly state: 'whole';
      readonly server_id: DiscordId;
      readonly started_at: Time;
      readonly finished_at: Time;
      readonly members: readonly DiscordMember[];
      /** The chosen roles that exist there, with their names then (F). From S1. For the screens. */
      readonly roles: readonly Named[];
    }
  | {
      readonly state: 'partial';
      readonly refusal: Refusal<
        'not_connected' | 'discord_offline' | 'discord_refused' | 'unexpected'
      >;
    }
  | { readonly state: 'role_missing'; readonly refusal: Refusal<'role_missing'> };

/**
 * A single fresh read of one member (F, G). Only `not_a_member` says that somebody left.
 * From 1.5. For 2.5, 2.6 and 3.1.
 */
export type MemberReading =
  | { readonly state: 'member'; readonly member: DiscordMember; readonly read_at: Time }
  | { readonly state: 'not_a_member'; readonly read_at: Time }
  | { readonly state: 'bot'; readonly read_at: Time }
  | {
      readonly state: 'not_known';
      readonly refusal: Refusal<
        'not_connected' | 'discord_offline' | 'discord_refused' | 'unexpected'
      >;
    };

/**
 * Who gets a message, and about which account (D: both count as the target). From 2.5 and 2.7. For
 * 1.5.
 */
export interface MessageTarget {
  readonly person_id: PersonId;
  readonly discord_id: DiscordId;
  readonly account: Target<'jellyfin'>;
}

/**
 * A private message (G). Refused only as `message_refused`. It cannot be read, so it is never
 * `not_done`. From 1.5. For 2.5 and 2.7.
 */
export type Delivery = Outcome<
  { readonly message_id: DiscordId },
  'message_refused',
  never,
  'result_unknown' | 'discord_offline'
>;

/**
 * Discord, `server/discord/` (G). DECISION: the design names what it does, not its functions. An
 * observe-only start (J) reaches it as `observe_only`, given by `server/main.ts` when it makes it.
 * Then `apply` connects and reads but **does not touch the command list**, and both sends answer
 * `not_sent` with `observe_only`. Nobody can block that from outside, because the old command is
 * cleared inside `apply`. 1.5 has a test for each.
 * From 1.5; the demo's version from 3.3. For 2.1, 2.4 to 2.7, 3.1 and 3.2.
 */
export type MakeDiscord = (options: { readonly observe_only: boolean }) => Discord;

/** What `MakeDiscord` gives (G). From 1.5 and 3.3. For 2.1, 2.4 to 2.7, 3.1 and 3.2. */
export interface Discord {
  /**
   * Connects, reconnects or disconnects to match the saved settings. On every connection it clears
   * the old command, unless `observe_only`.
   */
  apply(connection: DiscordConnection): Promise<Result<void, ReadingCode>>;
  readMembers(chosen_roles: readonly DiscordId[]): Promise<DiscordReading>;
  readMember(id: DiscordId): Promise<MemberReading>;
  sendLogin(
    step: StepRef<'send_login'>,
    login: Login,
    /** Null: the message says that none is set. Never the internal address (G). */
    public_url: PlainText | null,
  ): Promise<Delivery>;
  sendEmbyOff(step: StepRef<'send_emby_off'>, public_url: PlainText | null): Promise<Delivery>;
  lookUp(
    token: Secret,
    server_id: DiscordId | null,
  ): Promise<Result<DiscordFound, 'discord_offline' | 'discord_refused' | 'unexpected'>>;
  /** Something about a member changed, or the connection is back. A reason to read, no evidence. */
  onChange(listener: () => void): void;
  close(): Promise<void>;
}

// =============================================================================================
// Files (decisions B and I)
// =============================================================================================

/**
 * The arguments of the two carried backup classes (2b). From 1.1 and 2.4, joined in 3.2.
 * For 1.4, which owns the state type `T`.
 */
export interface NightlyInputs<S extends MediaServer, T> {
  readonly state: SavedState<T>;
  /** Null when the server is not connected. Asked again before each use. */
  readonly connection: () => Connected<S> | null;
  readonly schedule: () => { readonly at: TimeOfDay; readonly keep: number };
  readonly in_use: () => ReadonlySet<FileId>;
  /**
   * An observe-only start (J), from `server/main.ts` when it makes the class. These classes write
   * by the clock and past the gate, so each refuses by itself, at night and for `/api/backups/run`:
   * no Jellyfin backup is asked for, no clean-up request is written, and no file in `/snapshots` is
   * removed that this start did not write. Imports go on. 1.4 has a test for each.
   */
  readonly observe_only: boolean;
}

/**
 * Whether one file can be used for a copy now (B, D). `last_good_at` is when it was made. From 1.4.
 * For 1.8, 2.2 and 2.7.
 */
export type FileReady =
  | {
      readonly ready: true;
      readonly id: FileId;
      readonly fingerprint: Fingerprint;
      /** The file's own time, for the 48 hours. */
      readonly made_at: Time;
      /** When its import began, for "the next Emby file" (D). */
      readonly import_began_at: Time;
    }
  | {
      readonly ready: false;
      readonly reason: Exclude<FileReasonCode, 'account_not_in_file'>;
      readonly last_good_at: Time | null;
    };

/** Whether both files can be used (B, D). From 1.4. For 1.8, 2.2, 2.7 and 3.2. */
export interface FilesReady {
  readonly history: FileReady;
  /** Every Emby file the app knows, for `WorkFacts.next_file` at the turn-off (D). */
  readonly known_history: readonly Fingerprint[];
  readonly items: FileReady;
}

/**
 * One Emby account's history as read from the file (D). In memory only: titles are never stored.
 * From 1.4. For 1.3 and 2.7.
 */
export interface EmbyHistory {
  readonly file: FileId;
  readonly made_at: Time;
  readonly from: CopySource;
  readonly entries: readonly MediaItem[];
}

/** The Jellyfin titles from the file that may match that history (D). From 1.4. For 1.3 and 2.7. */
export interface JellyfinItems {
  readonly file: FileId;
  readonly made_at: Time;
  readonly server_id: ServerId<'jellyfin'>;
  readonly items: readonly MediaItem[];
}

// =============================================================================================
// Rules (decisions C, D, F and G): the results of server/people/facts.ts
// =============================================================================================

/**
 * Who qualifies, and with which plan (F). `not_known` changes nothing: two plan roles.
 * From 1.8. For 2.1, 2.2, 2.5, 2.6 and 3.1.
 */
export type Qualifying =
  | { readonly state: 'yes'; readonly plan: PlanId }
  | {
      readonly state: 'no';
      readonly plan: PlanId | null;
      readonly in_server: boolean;
      readonly missing_role_ids: readonly DiscordId[];
    }
  | { readonly state: 'not_known'; readonly plans: readonly PlanId[] };

/** Whether a pair counts as copied: its last copy was clean (C). From 1.8. For 2.2 and 2.7. */
export interface PairCopied {
  readonly pair: Pair;
  readonly counts: boolean;
  readonly copied_at: Time | null;
  /** The last copy of this pair, clean or not. */
  readonly last: StoredCopy | null;
}

/**
 * Whether End Emby passes its check (D). `not_linked`: the two accounts are not linked to one and
 * the same person. `account_missing`: one of them is gone from its server. Whether the Emby account
 * is on is not part of it; the `end_emby` row of H names that beside this check.
 * From 1.8. For 2.2 and 2.7.
 */
export type EndEmbyReady =
  | { readonly ready: true }
  | {
      readonly ready: false;
      readonly refusal: Refusal<
        | 'not_linked'
        | 'account_missing'
        | 'jellyfin_not_ready'
        | 'history_not_ready'
        | 'items_not_ready'
        | 'protected_account'
      >;
    };

/** Whether a private message may go to this person (G). From 1.8. For 2.2, 2.5 and 2.7. */
export type MayBeMessaged =
  | { readonly may: true; readonly discord_id: DiscordId }
  | {
      readonly may: false;
      readonly why: 'not_in_discord' | 'left_discord' | 'discord_off' | 'no_access';
    };

/**
 * What the questions and the three lists are calculated from (F), in the order of the design:
 * `questions(records, matches, files, backups, now)`. From 1.1, 1.4 and 2.3. For 2.2, 3.1 and 3.2.
 */
export type PeopleInput = readonly [
  records: RecordsView,
  matches: Pick<MatchesAnswer, 'same_name' | 'guesses' | 'fits_several' | 'rest'>,
  files: FilesReady,
  backups: BackupStatus,
  now: Time,
];
/**
 * Who may own which account, a pure function (H). 2.4 and 3.1 get the number of unanswered accounts
 * from its result handed to them when they are created, and import nothing of the matching (F,
 * "Make accounts"), because 2.3 is built beside 2.4. From 2.3. For 2.2, 2.4, 2.5, 3.1 and 3.2.
 */
export type Matches = (records: RecordsView, now: Time) => MatchesAnswer;

/** `questions` (F), a pure function. From 2.2. For 3.1 and 3.2. */
export type Questions = (...input: PeopleInput) => readonly Need[];

/**
 * What "leave it" holds for a question that is open about this person now, as text: the occasion,
 * the plan, the baseline, the number allowed or the work ID (F, table of questions, last column).
 * Null while the question is not asked, and then "leave it" is refused. It must be exactly the text
 * that `questions` compares the saved answers with. From 2.2, handed in by 3.2. For 2.3.
 */
export type LeftHolds = (
  records: RecordsView,
  about: {
    readonly person_id: PersonId;
    readonly question: LeavableQuestion;
    /** Only for `work_stopped`. */
    readonly work_id: WorkId | null;
  },
) => PlainText | null;

// =============================================================================================
// What the finished parts call in each other (section 5, "Answers")
// =============================================================================================

/**
 * "Run a reading" (F). One at a time for each service; a request during a reading causes another
 * fresh one after it. Resolves when a reading that began after the call has ended.
 * From 2.1. For 2.4, 2.5 to 2.7, 3.1 and 3.2.
 */
export type RunReading = (
  service: Service,
) => Promise<Result<{ readonly at: Time }, ReadingCode | 'not_connected'>>;

/** "Run automation" (F): decide once who is owed what. From 3.1. For 3.2. */
export type RunAutomation = () => Promise<void>;

/** Tells the engine that there may be work to do (D). From 2.5. For 3.1 and 3.2. */
export type RunWork = () => void;

/**
 * "Is this session still good" (E): asked again directly before a commit that followed a wait.
 * From 1.6. For 1.7, 2.4, 2.5 and 3.2.
 */
export type SessionStillGood = () => Promise<
  Result<void, 'signed_out' | 'not_admin' | 'media_offline' | 'wrong_server'>
>;

/**
 * The options of `createApp` (A, J). The names are those that `scripts/browser-demo.mjs` passes.
 * What is left out is read from the environment, as today. From 3.2. For 1.6 (tests), 1.7 and 3.3.
 */
export interface CreateAppOptions {
  readonly demo?: boolean;
  readonly demoPassword?: string;
  readonly dataDir?: string;
  readonly secureCookie?: boolean;
  readonly allowedHosts?: string[];
  readonly staticDir?: string;
  /** In tests, in place of what the build wrote into `dist/build-revision.txt`. */
  readonly buildRevision?: string | null;
  /** Only `server/main.ts` reads it, and gives it to each part that could write (J). */
  readonly observeOnly?: boolean;
  readonly clientFactory?: ClientFactory;
  readonly authClient?: JellyfinAuthentication;
}

/**
 * What `createApp` returns, as far as `server/index.ts` and the test world use it (2a, J). From
 * 3.2. For 1.7 and 3.3.
 */
export interface RunningApp {
  listen(options: { host: string; port: number }): Promise<string>;
  close(): Promise<void>;
}
