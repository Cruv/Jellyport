/**
 * Every shape that the interface and the server share (sections 3 E, F, H and 5 of
 * docs/rewrite/design/04-architecture.md): the answers, the bodies, the route tables, and the
 * basics they are made of. Types, lists and four small tables. No behaviour.
 *
 * This file imports `./codes.js` and nothing else, so that the interface can use it without server
 * code (tests-ts/contracts.test.ts). The shapes that only server tasks share are in
 * `server/contracts.ts`, which imports from here.
 *
 * Reading a doc comment: the letter is the design section, then who makes the thing ("from") and
 * who uses it ("for"), by task number. "Screens" are tasks 4.1 to 4.5.
 * `DECISION` marks a spot where the design is silent and this file took the narrowest reading.
 *
 * Rules that hold for both files:
 * - A secret is a `Secret`. It cannot be assigned to a `PlainText` field, and every text field of a
 *   record, fact or answer is `PlainText`. A plain `string` can be assigned to `PlainText`.
 * - JSON columns have closed types. None has room for a raw server answer or a title.
 * - An absent value is `null`, never a missing field. Only `createApp` has optional fields, and a
 *   mark that is not sent. A field typed `never` is one that must not be there.
 *
 * Only the manager edits this file after task 0.2.
 */
import type {
  AnswerCode,
  ByHandCode,
  FileReasonCode,
  FirstStartCode,
  GuessCode,
  HistoryCode,
  JellyfinReasonCode,
  LostPlanCode,
  NextCode,
  NoticeCode,
  QuestionCode,
  ReadingCode,
  RefusalCode,
  RouteCode,
  SetupCode,
  SharedCode,
  WorkCode,
} from './codes.js';

declare const brand: unique symbol;
declare const secret: unique symbol;
// =============================================================================================
// Basics
// =============================================================================================

/**
 * A password, key or token in memory (C). It can go to a client, never into a `PlainText`. From
 * 1.1, 1.6 and 2.4. For 1.2, 1.4, 1.5 and 2.5.
 */
export type Secret = string & { readonly [secret]: true };

/**
 * Text that may be stored and answered as it is (C). Any string except a `Secret`. From 0.2. For
 * every task.
 */
export type PlainText = string & { readonly [secret]?: never };

/**
 * Added to a shape that must never carry a secret, so that a saved connection or a login cannot be
 * spread or passed into it (C, E). From 0.2. For 1.1, 2.4, 2.5 and 3.2.
 */
export interface NoSecret {
  readonly password?: never;
  readonly key?: never;
  readonly token?: never;
  readonly encrypted?: never;
  readonly login?: never;
}

/**
 * A time as `Date.prototype.toISOString` writes it, so that text order is time order (C). DECISION:
 * the design names no format. From 0.2. For every task.
 */
export type Time = PlainText;

/** The two media servers (C). From 0.2. For every task. */
export const MEDIA_SERVERS = ['emby', 'jellyfin'] as const;

/** One of them (C). From 0.2. For every task. */
export type MediaServer = (typeof MEDIA_SERVERS)[number];

/** What is read from outside, `readings.service` (C). From 0.2. For 1.1, 2.1, 3.1 and 3.2. */
export const SERVICES = ['discord', 'emby', 'jellyfin'] as const;

/** One of them (C). From 0.2. For 1.1, 2.1, 3.1 and 3.2. */
export type Service = (typeof SERVICES)[number];

/**
 * Our own IDs, the `id` columns (C, E). DECISION: whole numbers that are never used twice, also
 * after a row was deleted (`AUTOINCREMENT`), because an old page may still name one. From 1.1. For
 * every later task.
 */
export type PersonId = number & { readonly [brand]: 'person' };

/** `work.id` (C). From 1.1. For 2.2 to 3.2. */
export type WorkId = number & { readonly [brand]: 'work' };

/** `history.id`, also the place to read on from (C, E). From 1.1. For 3.2. */
export type HistoryId = number & { readonly [brand]: 'history' };

/**
 * `accounts.id`, marked with its server so that the two sides of a copy cannot be swapped (C, D).
 * From 1.1. For every later task.
 */
export type AccountId<S extends MediaServer = MediaServer> = number & {
  readonly [brand]: 'account';
  readonly server: S;
};

/**
 * The media server's own ID of an account, and of itself (C, D). From 1.2. For 1.1, 1.3, 1.4 and
 * 2.1 to 2.7.
 */
export type ServerAccountId<S extends MediaServer = MediaServer> = PlainText & {
  readonly [brand]: 'server_account';
  readonly server: S;
};

/** The ID a media server gives itself (C). From 1.2. For 1.1, 1.3, 1.4 and 2.1 to 2.8. */
export type ServerId<S extends MediaServer = MediaServer> = PlainText & {
  readonly [brand]: 'server';
  readonly server: S;
};

/**
 * An ID that Discord gave: a member, a server, a role, an application or a message (G). A name does
 * not fit. From 1.5. For 1.1 and every later task.
 */
export type DiscordId = PlainText & { readonly [brand]: 'discord' };

/**
 * A plan of ours. DECISION: the old `tier_id`, such as `sloop`. Not its name and not its role (C,
 * F). From 1.1 and 2.4. For 1.8, 2.1 and 2.2.
 */
export type PlanId = PlainText & { readonly [brand]: 'plan' };

/**
 * The place of an account in a person's set (C). A plan's number is a number of slots (F). From 1.8
 * and 2.3. For 1.1, 2.2 and 2.5 to 2.7.
 */
export type Slot = 1 | 2 | 3;

/**
 * The value that says whether anything changed since the owner looked (E).
 * From 1.8 (`server/people/seen.ts`), the only maker. For 2.3 to 2.7, 3.2 and the screens.
 */
export type Seen = PlainText & { readonly [brand]: 'seen' };

// --- Facts of a code -------------------------------------------------------------------------

/** A code without facts (E). From 0.2. For every task that refuses. */
export type NoFacts = Readonly<Record<string, never>>;

/**
 * The facts that go with a refusal or a stop (E: `{ code, facts }`; D). A code that is not here has
 * none. DECISION: E gives the outline only; each entry is what the design says about that code.
 * From every task that refuses, 1.2 to 3.2. For 2.2, 3.2 and the screens.
 */
export interface CodeFacts {
  /**
   * `seen` is the present version on a route. `account` is the present state when work stops.
   * `is_on` is the value just read when turning an account on or off found another change.
   */
  changed: { seen: Seen | null; account: AccountFact | null; is_on: boolean | null };
  too_many_tries: { retry_after_seconds: number };
  busy: { work_id: WorkId | null };
  media_offline: { server: MediaServer };
  media_busy: { server: MediaServer };
  media_refused: { server: MediaServer };
  wrong_server: { server: MediaServer };
  role_missing: { role_ids: readonly DiscordId[] };
  newcomer: { person_id: PersonId; since: Time | null };
  matching_open: { unanswered: number };
  protected_account: { account: AccountFact | null };
  account_missing: { account: AccountFact | null };
  not_set_up: { account: AccountFact };
  not_linked: { account: AccountFact | null };
  not_connected: { service: Service };
  /** The work of the first request, if it has any. */
  different_request: { work_id: WorkId | null };
  /** About the slot. `account` is null when there is none in it yet. */
  not_allowed_on: { slot: Slot; allowed: 0 | Slot; account: AccountFact | null };
  name_taken: { slot: Slot; name: PlainText; server: MediaServer };
  name_appeared: { slot: Slot; name: PlainText };
  name_is_member: { slot: Slot; name: PlainText };
  /** Without the text: a bad request is not repeated in the answer. */
  name_not_valid: { slot: Slot };
  account_not_new: { slot: Slot; name: PlainText };
  /** `pair` is null from the gate, which does not know our IDs. */
  jellyfin_not_ready: { pair: Pair | null; reason: JellyfinReasonCode };
  history_not_ready: { reason: FileReasonCode; made_at: Time | null };
  items_not_ready: {
    reason: Exclude<FileReasonCode, 'account_not_in_file'>;
    made_at: Time | null;
  };
  copy_incomplete: { pair: Pair; copy: CopyFacts };
  nothing_copied: { pair: Pair; copy: CopyFacts };
  /** `copy` is null when the check found it before a copy began, `pair` as above. */
  marks_not_safe: { pair: Pair | null; copy: CopyFacts | null };
  /** `copy` is null when waiting work was cancelled. */
  stopped_by_owner: { copy: CopyFacts | null };
}

/** The facts of one code (E). From 0.2. For every task that refuses. */
export type FactsOf<C extends RefusalCode> = C extends keyof CodeFacts
  ? CodeFacts[C] & NoSecret
  : NoFacts;

/**
 * A code with its facts, never a sentence and never the text of an error (E). From every task that
 * refuses, 1.2 to 3.2. For 2.2, 3.2 and the screens.
 */
export type Refusal<C extends RefusalCode = RefusalCode> = C extends RefusalCode
  ? { readonly code: C; readonly facts: FactsOf<C> }
  : never;

// =============================================================================================
// Records (decision C)
// =============================================================================================

// --- settings --------------------------------------------------------------------------------

/**
 * One plan: its role, its name and its number of slots (C, F). From 1.1 and 2.4. For 1.8, 2.1, 2.2
 * and 3.2.
 */
export interface Plan {
  readonly id: PlanId;
  readonly name: PlainText;
  readonly role_id: DiscordId | null;
  readonly slots: Slot;
}

/**
 * The two switches (F). `make` is switch 1, `turn_off` is switch 2. From 2.4. For 1.1, 2.2 and 3.1.
 */
export const SWITCHES = ['make', 'turn_off'] as const;

/** One of them (F). From 2.4. For 1.1, 2.2 and 3.1. */
export type Switch = (typeof SWITCHES)[number];

/**
 * On means that `on_since` is set; the server sets it. Never on yet means `first_time` (F). From
 * 1.1 and 2.4. For 2.2 and 3.1.
 */
export interface SwitchState {
  readonly on_since: Time | null;
  readonly ever_on: boolean;
}

/** A time of day in the container's `TZ` (I). From 2.4. For 1.4 and the screens. */
export interface TimeOfDay {
  readonly hour: number;
  readonly minute: number;
}

/**
 * The setting `plans` (C). `required_role_ids` are the old Verified and ToS roles. DECISION: kept
 * with the plans. From 1.1 and 2.4. For 1.8, 2.1, 2.2 and the screens.
 */
export interface PlanSettings {
  readonly required_role_ids: readonly DiscordId[];
  readonly plans: readonly Plan[];
}

/**
 * The setting `backups` (C, I). No on and off: a nightly file is made whenever its server is
 * connected.
 * From 1.1 and 2.4. For 1.4 and the screens.
 */
export interface BackupSettings {
  readonly jellyfin: TimeOfDay;
  readonly emby_history: TimeOfDay;
  readonly keep: number;
}

/**
 * One pair of folders (E): `source` on Emby, `target` on Jellyfin. The same fields as `PathMapping`
 * of `server/matching.ts`, written again so that the interface loads no server code.
 * From 1.1 and 2.4. For 1.3, 2.7 and the screens.
 */
export interface FolderPair {
  readonly source: PlainText;
  readonly target: PlainText;
}

/** The parts read from the old database (C). From 1.1. For 1.6 and 2.4. */
export const CARRIED_PARTS = ['signin', 'jellyfin', 'emby', 'discord', 'plans', 'folders'] as const;

/** One of them (C). From 1.1. For 1.6 and 2.4. */
export type CarriedPart = (typeof CARRIED_PARTS)[number];

/**
 * What the first start found (C). `absent` was not there; `unreadable` was there and is lost. From
 * 1.1. For 1.6, 2.4 and the screens.
 */
export type FirstStart =
  | {
      readonly code: Exclude<FirstStartCode, 'connections_carried'>;
      readonly at: Time;
    }
  | {
      readonly code: Extract<FirstStartCode, 'connections_carried'>;
      readonly at: Time;
      readonly parts: Readonly<Record<CarriedPart, 'carried' | 'absent' | 'unreadable'>>;
      readonly emby_was_cleared: boolean;
      readonly server_id_disagreed: boolean;
    };

/** The keys of `settings` (C). From 0.2. For 1.1 and 2.4. */
export const SETTING_NAMES = [
  'signin',
  'jellyfin',
  'emby',
  'discord',
  'plans',
  'switches',
  'backups',
  'folders',
  'first_start',
] as const;

/** One of them (C). From 0.2. For 1.1 and 2.4. */
export type SettingName = (typeof SETTING_NAMES)[number];

// --- people, accounts and the owner's answers ------------------------------------------------

/** `people.keep` (C). From 0.2. For 1.1, 1.8, 2.2, 2.3 and 3.1. */
export const KEEP = ['plan', 'free'] as const;

/** One of them (C). From 2.3. For 1.1, 1.8, 2.2 and 3.1. */
export type Keep = (typeof KEEP)[number];

/** `accounts.off_by` (C). From 0.2. For 1.1. */
export const OFF_BY = ['owner', 'plan', 'emby_ended'] as const;

/** One of them (C). From 2.6 and 2.7. For 1.1, 1.8 and 2.2. */
export type OffBy = (typeof OFF_BY)[number];

/**
 * Why a turn-off was asked for (F). `plan`: automation, or the answer to `lost_plan`; only a loss or
 * a decrease that was seen counts. `free_ended`: the owner ended free access, so the plan's number
 * of today decides, with no decrease to go by (7, "2.6 reviews"). `owner`: any other. The server
 * works it out, and nothing a browser sends says it. An account that goes off by `free_ended` gets
 * the `off_by` `plan`, so that somebody who pays again becomes `qualifies_again`. From 2.3, 3.1 and
 * 3.2. For 2.6 and the screens.
 */
export const TURN_OFF_BECAUSE = ['owner', 'plan', 'free_ended'] as const;

/** One of them (F). From 2.3, 3.1 and 3.2. For 2.6 and the screens. */
export type TurnOffBecause = (typeof TURN_OFF_BECAUSE)[number];

/**
 * Counts by reason, in titles. Never which titles (C, D). From 1.3. For 1.1, 2.2, 2.7 and the
 * screens.
 */
export interface CopyCounts {
  readonly copied: number;
  readonly already_there: number;
  readonly unclear: number;
  readonly not_found: number;
  readonly not_written: number;
}

/**
 * How a copy ended (D). Only `clean` counts as copied (C). `changed`: a permission or a link was
 * different while it ran. From 1.3. For 1.1, 1.8, 2.2 and 2.7.
 */
export type CopyEnd =
  | 'clean'
  | Extract<
      WorkCode,
      | 'copy_incomplete'
      | 'nothing_copied'
      | 'marks_not_safe'
      | 'library_changed'
      | 'stopped_by_owner'
      | 'result_unknown'
      | 'changed'
    >;

/**
 * The last copy as the interface sees it (C, H). Without the Emby server's own IDs: `pair` names
 * both accounts. The record is `StoredCopy` in `server/contracts.ts`. From 2.2, 2.7 and 3.2. For
 * the screens.
 */
export interface CopyFacts {
  readonly from?: never;
  readonly end: CopyEnd;
  readonly at: Time;
  /** When the Emby file was made (B). */
  readonly history_at: Time;
  readonly counts: CopyCounts;
}

/**
 * The questions with a stored "leave it" (F). `many_new` leaves each person's `accounts_owed`. From
 * 2.2. For 1.1, 2.3, 3.1 and 3.2.
 */
export type LeavableQuestion = Extract<
  QuestionCode,
  'qualifies_again' | 'paid_but_off' | 'lost_plan' | 'accounts_owed' | 'work_stopped'
>;

// --- work and steps --------------------------------------------------------------------------

/**
 * `work.kind` (D). From 0.2. For 1.1 and 2.2 to 3.2.
 */
export const WORK_KINDS = [
  'make',
  'move',
  'copy',
  'end_emby',
  'turn_off',
  'turn_on',
  'send_login',
] as const;

/** One of them (D). From 0.2. For 1.1 and 2.2 to 3.2. */
export type WorkKind = (typeof WORK_KINDS)[number];

/** `work.state` (D). From 0.2. For 1.1, 2.2, 2.5 to 2.7 and 3.2. */
export const WORK_STATES = ['held', 'waiting', 'running', 'checking', 'done', 'stopped'] as const;

/** One of them (D). From 2.5 to 2.7. For 1.1, 2.2 and 3.2. */
export type WorkState = (typeof WORK_STATES)[number];

/**
 * Null in `waits_for` means that it waits for its turn (D). From 2.5. For 1.1, 2.2, 2.7 and 3.2.
 */
export const WAITS_FOR = ['next_emby_file', ...SERVICES] as const;

/** One of them (D). From 2.5 and 2.7. For 1.1, 2.2 and 3.2. */
export type WaitsFor = (typeof WAITS_FOR)[number];

/**
 * An account to make: its slot and, only if the owner typed one, its name (D). From 3.1 and 3.2.
 * For 2.5 and 2.7.
 */
export interface NewAccount {
  readonly slot: Slot;
  readonly typed_name: PlainText | null;
}

/** Both sides of a copy, always named, never paired by slot (D). From 3.2. For 1.8, 2.2 and 2.7. */
export interface Pair {
  readonly emby: AccountId<'emby'>;
  readonly jellyfin: AccountId<'jellyfin'>;
}

/**
 * The same for a move, where the Jellyfin side may still have to be made (D, E). From 3.2. For 2.7.
 */
export interface MovePair {
  readonly emby: AccountId<'emby'>;
  readonly jellyfin: AccountId<'jellyfin'> | NewAccount;
}

/**
 * One for each request that goes outside (D). The check before the work, the read-back and
 * the wait for a file send nothing, so they are not rows in `steps`. A copy and its read-back
 * are one step, because a transfer cannot return without one (4.1, safeguard 3). From 2.5 to 2.7.
 * For 1.1, 1.2, 1.5, 2.2 and 3.2.
 */
export const STEP_ACTIONS = [
  'make_account',
  'apply_template',
  'turn_off',
  'turn_on',
  'copy',
  'send_login',
  'send_emby_off',
] as const;

/** One of them (D). From 2.5 to 2.7. For 1.1, 1.2, 1.5 and 3.2. */
export type StepAction = (typeof STEP_ACTIONS)[number];

/** `steps.state` (D). From 0.2. For 1.1, 2.2, 2.5 to 2.7 and 3.2. */
export const STEP_STATES = ['waiting', 'sent', 'done', 'refused', 'unknown', 'not_done'] as const;

/** One of them (D). From 2.5 to 2.7. For 1.1, 2.2 and 3.2. */
export type StepState = (typeof STEP_STATES)[number];

// --- logins, history, saved state ------------------------------------------------------------

/** `logins.state` (C, G). From 0.2. For 1.1 and 2.5. */
export const LOGIN_STATES = ['held', 'sending', 'refused', 'unknown'] as const;

/** One of them (C, G). From 2.5. For 1.1, 2.2 and 3.2. */
export type LoginState = (typeof LOGIN_STATES)[number];

/**
 * What changed a switch (C, E, F). `owner`: at the switch itself. The others turn both off: a
 * changed Discord server or role, disconnecting Emby, and disconnecting Jellyfin with the reset
 * command. From 2.4 and 2.8. For the screens.
 */
export const SWITCH_CHANGED_BECAUSE = [
  'owner',
  'discord_changed',
  'emby_disconnected',
  'jellyfin_disconnected',
] as const;

/** One of them (C). From 2.4. For the screens. */
export type SwitchChangedBecause = (typeof SWITCH_CHANGED_BECAUSE)[number];

/**
 * The facts of each history line (C). Names are the names at that time. Never a password, a message
 * text or a title.
 * From 2.1, 2.3 to 2.7 and 3.1. For 3.2 and the screens.
 */
interface HistoryFactShapes {
  person_joined: { readonly name: PlainText };
  person_left: { readonly name: PlainText };
  person_renamed: { readonly was: PlainText; readonly name: PlainText };
  plan_changed: {
    readonly qualifies: boolean;
    readonly was: PlainText | null;
    readonly plan: PlainText | null;
    /**
     * Every required role they did not have then, by its name then, null if that was not known.
     * Empty when they were not in the server, and in a line from before S1. From S1. For the screens.
     */
    readonly missing: readonly (PlainText | null)[];
  };
  account_renamed: AccountLine & { readonly was: PlainText };
  account_gone: AccountLine;
  account_back: AccountLine;
  account_protected: AccountLine;
  account_on_by_others: AccountLine;
  account_off_by_others: AccountLine;
  person_added: { readonly name: PlainText };
  account_linked: AccountLine & { readonly slot: Slot };
  account_unlinked: AccountLine;
  guess_refused: AccountLine;
  keep_changed: { readonly keep: Keep };
  question_left: { readonly question: LeavableQuestion | 'many_new' };
  account_made: AccountLine & { readonly slot: Slot };
  account_turned_on: AccountLine;
  account_turned_off: AccountLine & { readonly off_by: OffBy };
  history_copied: {
    readonly from: AccountLine;
    readonly to: AccountLine;
    readonly end: CopyEnd;
    readonly counts: CopyCounts;
  };
  login_sent: AccountLine;
  /** `not_done`: a check before sending refused, for example `not_a_member`; nothing was sent. */
  login_not_sent: AccountLine &
    (
      | { readonly state: 'refused'; readonly code: Extract<WorkCode, 'message_refused'> }
      | {
          readonly state: 'unknown';
          readonly code: Extract<WorkCode, 'result_unknown' | 'discord_offline'>;
        }
      | { readonly state: 'not_done'; readonly code: SharedCode }
    );
  login_shown: AccountLine;
  login_received: AccountLine;
  /**
   * The account is the one the message is about. `not_done`: a check before sending refused, for
   * example `not_a_member`, and nothing was sent.
   */
  emby_off_message: AccountLine &
    (
      | { readonly state: 'done'; readonly code: null }
      | { readonly state: 'refused' | 'unknown' | 'not_done'; readonly code: WorkCode }
    );
  work_ended: {
    readonly kind: WorkKind;
    readonly state: Extract<WorkState, 'done' | 'stopped'>;
    readonly code: WorkCode;
  };
  settings_saved: { readonly setting: SettingName };
  switch_changed: {
    readonly switch: Switch;
    readonly on: boolean;
    readonly because: SwitchChangedBecause;
  };
  server_disconnected: { readonly server: MediaServer };
  server_forgotten: { readonly server: MediaServer; readonly accounts: number };
}

/** The facts of each history line, none with room for a login (C). From and for: as above. */
export type HistoryFacts = {
  [C in keyof HistoryFactShapes]: HistoryFactShapes[C] & NoSecret;
};

/**
 * An account as a history line names it, readable also after the account is gone (C). From 2.1, 2.3
 * and 2.5 to 2.7. For 1.1 and the screens.
 */
export interface AccountLine {
  readonly server: MediaServer;
  readonly account: PlainText;
}

/**
 * `history` (C). `person_id` is null for a line about the app. From 1.1. For 3.2 and the screens.
 */
export type HistoryLine = {
  [C in HistoryCode]: {
    readonly id: HistoryId;
    readonly at: Time;
    readonly person_id: PersonId | null;
    readonly code: C;
    readonly facts: HistoryFacts[C];
  };
}[HistoryCode];

// =============================================================================================
// Outside (decisions D and G, safeguards 3 to 9)
// =============================================================================================

// --- Discord ---------------------------------------------------------------------------------

/** Something in Discord with a name (E, G). From 1.5. For 2.4, 3.2 and the screens. */
export interface Named {
  readonly id: DiscordId;
  readonly name: PlainText;
}

/**
 * A chosen role (E, F). `name` is what the last whole reading since the app started called it, and
 * null if none had it. A role that was deleted since keeps its name until then, because a reading
 * without a chosen role is not whole. From S1. For the screens.
 */
export interface RoleName {
  readonly id: DiscordId;
  readonly name: PlainText | null;
}

/** A required role, and whether somebody has it (F, H). From S1. For the screens. */
export interface RequiredRole extends RoleName {
  readonly has: boolean;
}

/**
 * Servers and ordinary roles found with a token (E, G). `roles` is empty until a server is chosen.
 * From 1.5. For 2.4, 3.2 and the screens.
 */
export interface DiscordFound {
  readonly application_id: DiscordId;
  readonly servers: readonly Named[];
  readonly roles: readonly Named[];
}

// =============================================================================================
// Files (decisions B and I)
// =============================================================================================

/**
 * The two nightly files, as `POST /api/backups/run` names them (E). `saved_state` calls the
 * Jellyfin one `jellyfin_backup` (C). From 1.4. For 2.2, 3.2 and the screens.
 */
export const NIGHTLY_FILES = ['jellyfin', 'emby_history'] as const;

/** One of them (E, I). From 1.4. For 2.2, 3.2 and the screens. */
export type NightlyFile = (typeof NIGHTLY_FILES)[number];

interface NightlyStatus {
  readonly at: TimeOfDay;
  readonly next_run_at: Time | null;
  readonly running: boolean;
  /** When the last good file was made. */
  readonly last_good_at: Time | null;
  /** Why the last run failed; null after a good one. */
  readonly code: FileReasonCode | WorkCode | null;
}

/**
 * Backup status (E, I). From 1.4; `own_copy` from 2.8. For 2.2, 3.2 and the screens.
 */
export interface BackupStatus {
  /** Without them there is no copy; the rest of the app works (B). */
  readonly helper: boolean;
  readonly folder: boolean;
  readonly jellyfin: NightlyStatus & {
    /** Made is not the same as read by the helper (I). */
    readonly last_made_at: Time | null;
    readonly last_read_at: Time | null;
    /** The backup that has no known result, for `release` (F). */
    readonly attempt: {
      readonly id: PlainText;
      readonly started_at: Time;
      readonly uncertain: boolean;
    } | null;
    /** False: backups are made and none is deleted (I). */
    readonly cleans_up: boolean;
    /** Files of ours that are never cleaned up. */
    readonly left_over: number;
  };
  readonly emby_history: NightlyStatus;
  /** Jellyport's own nightly copy. Null until the first one. */
  readonly own_copy: {
    readonly at: Time;
    readonly good: boolean;
    readonly kept: number;
  } | null;
}

// =============================================================================================
// Rules (decisions C, D, F and G): the results of server/people/facts.ts
// =============================================================================================

/**
 * Which slots a person may use (F). A slot is in use while an account is linked to it, on, off or
 * missing. `covered` are the lowest slots in use, up to `allowed`. Free access allows three.
 * `empty` are the slots with no account; by itself it allows nothing. `room` are the empty slots
 * the plan still has room for: the lowest of `empty`, as many as `allowed` less the slots in use,
 * and none when that is zero or less. Like every fact it describes and permits nothing: the task
 * that makes an account asks again with a fresh reading.
 * From 1.8. For 2.2, 2.3, 2.5, 2.6 and 3.1.
 */
export interface SlotsCovered {
  readonly allowed: 0 | Slot;
  readonly in_use: readonly Slot[];
  readonly covered: readonly Slot[];
  readonly not_covered: readonly Slot[];
  readonly empty: readonly Slot[];
  readonly room: readonly Slot[];
}

// =============================================================================================
// Answers (decisions E, F and H)
// =============================================================================================

/**
 * Why an account is off, as the owner reads it (H, `turn_on`). From 2.2. For 3.2 and the screens.
 */
export const WHY_OFF = [...OFF_BY, 'somebody_else'] as const;

/** One of them (H). From 2.2. For 3.2 and the screens. */
export type WhyOff = (typeof WHY_OFF)[number];

/** One account in an answer. No raw server field (E). From 2.2, 2.3 and 3.2. For the screens. */
export type AccountFact<S extends MediaServer = MediaServer> = S extends MediaServer
  ? {
      readonly id: AccountId<S>;
      readonly server: S;
      readonly name: PlainText;
      readonly slot: Slot | null;
      readonly is_on: boolean;
      /** Null while it is on. */
      readonly off: WhyOff | null;
      /**
       * Null while it is on, and when it is `somebody_else`: nobody knows since when (H). From S1. For
       * the screens.
       */
      readonly off_since: Time | null;
      /**
       * As the last reading of the server marked it. A template chosen a moment ago is protected
       * at once by its ID and gets this mark with the reading that follows the save.
       */
      readonly protected: boolean;
      readonly missing_since: Time | null;
      readonly set_up: boolean;
    }
  : never;

/**
 * Both accounts of a copy, with what the sheet must state (H). From 2.2. For 3.2 and the screens.
 */
export interface PairFact {
  readonly emby: AccountFact<'emby'>;
  readonly jellyfin: AccountFact<'jellyfin'>;
  readonly copied_at: Time | null;
  readonly last: CopyFacts | null;
}

/**
 * A slot to fill, with the name it will get unless the owner types one (D). From 2.2. For 3.2 and
 * the screens.
 */
export interface SlotToMake {
  readonly slot: Slot;
  readonly name: PlainText;
}

/** The facts of each question (F, H). From 2.2. For 3.1, 3.2 and the screens. */
export interface NeedFacts {
  login_undelivered: {
    readonly account: AccountFact<'jellyfin'>;
    readonly state: Exclude<LoginState, 'sending'>;
    readonly may_be_messaged: boolean;
  };
  qualifies_again: { readonly accounts: readonly AccountFact[] };
  paid_but_off: { readonly accounts: readonly AccountFact[] };
  lost_plan: {
    readonly why: LostPlanCode;
    /**
     * Every account the plan does not cover, whatever was last read about on or off: the turn-off
     * names them all, and `is_on` of each says what was read. The question is asked because one of
     * them is on. Empty in a question about several people.
     */
    readonly accounts: readonly AccountFact[];
    /**
     * What the answer `give_free` would turn on besides: accounts their plan had turned off before.
     * Empty in a question about several people.
     */
    readonly free_turns_on: readonly AccountFact[];
    readonly plan_was: PlainText | null;
    readonly plan: PlainText | null;
  };
  many_new: NoFacts;
  accounts_owed: {
    readonly allowed: Slot;
    readonly has: number;
    readonly to_make: readonly SlotToMake[];
    /** Instead of "make N" (H). */
    readonly blocked: Extract<WorkCode, 'no_template' | 'template_unusable'> | null;
    /** Their make is held together with others (F). */
    readonly held: boolean;
  };
  whose_account: {
    readonly unanswered: number;
    /** The open guesses about this person. Empty in the one question with a number. */
    readonly guesses: readonly Guess[];
    readonly making_paused: boolean;
  };
  work_stopped: {
    readonly work_id: WorkId;
    readonly kind: WorkKind;
    /** `result_unknown` while it has been checking for 30 minutes. */
    readonly refusal: Refusal<WorkCode>;
    /**
     * The accounts the work names and has not finished: which one is still on after a turn-off
     * that stopped, for example. Empty for a copy and for End Emby, which have `pairs`.
     */
    readonly accounts: readonly AccountFact[];
    /** For another name: the slots whose name was refused. */
    readonly to_make: readonly SlotToMake[];
    /** The pairs the work names and has not finished: of a copy, a move and End Emby. */
    readonly pairs: readonly PairFact[];
    /**
     * The pairs of `pairs` that the answer `copy` copies now. `copy` is an answer exactly when this
     * is not empty. For End Emby also a pair that counts as copied whose last day is missing, once
     * the Emby file holds it (7, "A2"). The page and the route send these and no others.
     */
    readonly to_copy: readonly PairFact[];
  };
  backup_stuck: {
    readonly file: NightlyFile;
    readonly attempt: PlainText | null;
    readonly last_good_at: Time | null;
  };
}

/**
 * The questions that can be one question about several people (F). From 2.2. For 3.2 and the
 * screens.
 */
export type SharedQuestion = Extract<QuestionCode, 'lost_plan' | 'many_new' | 'whose_account'>;

/**
 * What a question is about. The number of a shared question is the length of `people` (F). From
 * 2.2. For 3.2 and the screens.
 */
export type About<C extends QuestionCode> = C extends 'backup_stuck'
  ? { readonly kind: 'app' }
  : | { readonly kind: 'person'; readonly person_id: PersonId }
    | (C extends SharedQuestion
        ? { readonly kind: 'people'; readonly people: readonly PersonId[] }
        : never);

/**
 * One entry of `needs` (F, H). `answers` are the ones possible now, so the interface decides
 * nothing. From 2.2. For 3.1, 3.2 and the screens.
 */
export type Need = {
  [C in QuestionCode]: {
    readonly code: C;
    readonly about: About<C>;
    readonly facts: NeedFacts[C];
    readonly answers: readonly AnswerOf<C>[];
  };
}[QuestionCode];

/**
 * The facts of each `next` (H). `history_at` is the date of the Emby file. From 2.2. For 3.2 and
 * the screens.
 */
export interface NextFacts {
  say_whose: { readonly guesses: readonly Guess[] };
  make_jellyfin: {
    readonly accounts: readonly {
      readonly emby: AccountFact<'emby'>;
      readonly to_make: SlotToMake;
    }[];
    readonly history_at: Time;
  };
  copy: { readonly pairs: readonly PairFact[]; readonly history_at: Time };
  copy_again: { readonly pairs: readonly PairFact[]; readonly history_at: Time };
  end_emby: { readonly pairs: readonly PairFact[]; readonly history_at: Time };
}

/** One entry of `next` (H). From 2.2. For 3.2 and the screens. */
export type Next = {
  [C in NextCode]: { readonly code: C; readonly facts: NextFacts[C] };
}[NextCode];

/** The facts of each `by_hand` (H). From 2.2. For 3.2 and the screens. */
export interface ByHandFacts {
  make_accounts: { readonly to_make: readonly SlotToMake[] };
  copy_once_more: { readonly pairs: readonly PairFact[]; readonly history_at: Time };
  turn_on: { readonly accounts: readonly AccountFact[] };
  turn_off: { readonly accounts: readonly AccountFact[] };
  /** What their plan had turned off, and free access turns on again (E). */
  give_free: { readonly turns_on: readonly AccountFact[] };
  /** The same for somebody who qualifies now: a slot above a smaller plan comes back on (E). */
  keep_if_plan_ends: { readonly turns_on: readonly AccountFact[] };
  /**
   * Every account their plan does not cover, on or off as last read: all of them without a plan,
   * the slots above the plan's number for somebody who pays. Empty when the plan covers them all.
   */
  end_free: { readonly turns_off: readonly AccountFact[] };
  not_theirs: { readonly accounts: readonly AccountFact[] };
  stop_work: { readonly work_id: WorkId; readonly kind: WorkKind };
}

/** One entry of `by_hand` (H). From 2.2. For 3.2 and the screens. */
export type ByHand = {
  [C in ByHandCode]: { readonly code: C; readonly facts: ByHandFacts[C] };
}[ByHandCode];

/** A fact on a person that has no answer (F). From 2.2. For 3.2 and the screens. */
export interface Notice {
  readonly code: NoticeCode;
  readonly accounts: readonly AccountFact[];
  /** Only for two plan roles: the names of both plans. */
  readonly plans: readonly PlainText[];
}

/** Work as the interface shows it (E, H). From 3.2. For the screens. */
export interface WorkFact {
  readonly id: WorkId;
  readonly person_id: PersonId;
  readonly kind: WorkKind;
  readonly by: 'owner' | 'automatic';
  readonly state: WorkState;
  readonly waits_for: WaitsFor | null;
  readonly refusal: Refusal<WorkCode> | null;
  readonly created_at: Time;
  readonly finished_at: Time | null;
  readonly steps: readonly {
    readonly action: StepAction;
    readonly state: StepState;
    /** The account it is about, by name. */
    readonly account: PlainText | null;
    readonly refusal: Refusal<WorkCode> | null;
  }[];
}

/** A person in the list (E, H). From 3.2. For the screens. */
export interface PersonSummary {
  readonly id: PersonId;
  readonly name: PlainText;
  readonly nickname: PlainText | null;
  readonly display_name: PlainText | null;
  readonly in_discord: boolean;
  readonly in_server: boolean;
  readonly keep: Keep;
  /** The plan's name. */
  readonly plan: PlainText | null;
  readonly qualifies: boolean;
  /**
   * Every required role, in the order of the settings. While they are not in the server they have
   * none. Empty for somebody who was never in Discord (F, H). From S1. For the screens.
   */
  readonly required_roles: readonly RequiredRole[];
  readonly accounts: readonly AccountFact[];
  readonly notices: readonly Notice[];
  readonly seen: Seen;
}

/**
 * Status of one service (E, H). `connected` false: never connected, disconnected, or switched off.
 * Connected with a refusal: it is set up and the latest reading failed, for example because it
 * cannot be reached. Connected without either: not read yet. From 2.4 and 3.2. For the screens.
 */
export type ServiceStatus =
  | { readonly connected: false; readonly last_read_at: Time | null; readonly refusal: null }
  | {
      readonly connected: true;
      readonly last_read_at: Time | null;
      readonly refusal: Refusal<ReadingCode> | null;
    };

/** `GET /api/state` (E). From 3.2, with 2.2. For the screens. */
export type StateAnswer =
  | { readonly unchanged: true; readonly seen: Seen }
  | {
      readonly unchanged: false;
      readonly seen: Seen;
      readonly people: readonly PersonSummary[];
      readonly needs: readonly Need[];
      readonly work: readonly WorkFact[];
      readonly services: Readonly<Record<Service, ServiceStatus>>;
      readonly backups: BackupStatus;
    };

/** `GET /api/people/:id` (E, H). `seen` is in the summary. From 3.2, with 2.2. For the screens. */
export interface PersonAnswer {
  readonly person: PersonSummary;
  readonly slots: SlotsCovered;
  readonly history: readonly HistoryLine[];
  readonly work: readonly WorkFact[];
  readonly needs: readonly Need[];
  readonly next: readonly Next[];
  readonly by_hand: readonly ByHand[];
}

/** One possible owner of an account, with the reason (H). From 2.3. For 2.2 and the screens. */
export interface Guess {
  readonly account: AccountFact;
  readonly person_id: PersonId;
  readonly slot: Slot;
  readonly reasons: readonly GuessCode[];
  /** The date for a newcomer: when they joined or took the name. */
  readonly newcomer_since: Time | null;
}

/** `GET /api/matches` (E, H). From 2.3. For 2.2 (what is unanswered), 3.1, 3.2 and the screens. */
export interface MatchesAnswer {
  /** Of the whole list, so an account that appeared since is not swept in. */
  readonly seen: Seen;
  readonly same_name: readonly Pick<Guess, 'account' | 'person_id' | 'slot'>[];
  readonly guesses: readonly Guess[];
  /**
   * Accounts that fit more than one person, with everybody they fit. They get no guess and are in
   * no answer for several accounts at once: the owner picks one of the people, or somebody else,
   * or says "not in Discord" for that account alone.
   */
  readonly fits_several: readonly {
    readonly account: AccountFact;
    readonly people: readonly PersonId[];
  }[];
  /** Accounts that fit nobody. Only these can be answered together as "not in Discord". */
  readonly rest: readonly AccountFact[];
  /** Also accounts of people who are not in Discord; `person_id` is theirs. */
  readonly can_be_picked: readonly {
    readonly account: AccountFact;
    readonly person_id: PersonId | null;
  }[];
  /** The accounts left out because their history cannot be moved (B). */
  readonly protected_no_move: readonly AccountFact[];
}

/** A fact that Setup shows (C, E, F, G). From 2.4. For 3.2 and the screens. */
export type SetupFact =
  | { readonly code: 'first_time'; readonly switch: Switch }
  | { readonly code: 'role_missing'; readonly role_ids: readonly DiscordId[] }
  | { readonly code: 'wrong_server'; readonly server: MediaServer }
  | { readonly code: Exclude<SetupCode, 'first_time' | 'role_missing' | 'wrong_server'> };

/** `GET /api/settings` (E). A secret is only "set" or not. From 2.4. For 3.2 and the screens. */
export interface SettingsAnswer {
  readonly jellyfin: NoSecret & {
    readonly seen: Seen;
    readonly status: ServiceStatus;
    readonly url: PlainText | null;
    readonly key_is_set: boolean;
    readonly server_id: ServerId<'jellyfin'> | null;
    readonly public_url: PlainText | null;
    readonly template_id: ServerAccountId<'jellyfin'> | null;
    readonly templates: readonly TemplateChoice[];
  };
  readonly emby: NoSecret & {
    readonly seen: Seen;
    readonly status: ServiceStatus;
    readonly url: PlainText | null;
    readonly key_is_set: boolean;
    readonly server_id: ServerId<'emby'> | null;
  };
  readonly discord: NoSecret & {
    readonly seen: Seen;
    readonly status: ServiceStatus;
    readonly on: boolean;
    readonly token_is_set: boolean;
    readonly application_id: DiscordId | null;
    readonly server_id: DiscordId | null;
  };
  readonly plans: PlanSettings & {
    readonly seen: Seen;
    /** How many people have more accounts than their plan allows (F). */
    readonly people_above: number;
    /** In the order of `required_role_ids` (E). From S1. For the screens. */
    readonly required_roles: readonly RoleName[];
  };
  readonly switches: Readonly<Record<Switch, SwitchState>> & {
    readonly seen: Seen;
    /** Why a switch cannot be turned on now. */
    readonly refused: Readonly<
      Record<
        Switch,
        Refusal<
          'no_baseline' | 'matching_open' | 'no_template' | 'template_unusable' | 'role_missing'
        > | null
      >
    >;
  };
  readonly backups: BackupSettings & {
    readonly seen: Seen;
    readonly status: BackupStatus;
  };
  /** Shown, not edited (E). */
  readonly folders: readonly FolderPair[];
  readonly first_start: FirstStart;
  readonly facts: readonly SetupFact[];
}

/** A Jellyfin account that can be the template (E). From 1.6 and 2.4. For the screens. */
export interface TemplateChoice {
  readonly id: ServerAccountId<'jellyfin'>;
  readonly name: PlainText;
}

/** `GET /api/session` (E). Before the sign-in it names nobody. From 1.6. For the screens. */
export interface SessionAnswer {
  readonly signed_in: boolean;
  /** The request token that every change carries. */
  readonly token: PlainText;
  readonly demo: boolean;
  readonly setup: 'needed' | 'connected' | 'done';
  /** Null until signed in, or when nothing was carried. */
  readonly carried: FirstStart | null;
  /**
   * The commit this build was made from, 40 hexadecimal digits, so that a published image can be
   * checked against what was meant to be published (`scripts/smoke.mjs`). Null until signed in, and
   * where the build has none: only the build of the image writes one.
   */
  readonly build_revision: PlainText | null;
}

/**
 * `GET /api/setup` and `POST /api/setup/connect` (E). Answered before sign-in, so it has no room
 * for a saved connection. From 1.6. For the screens.
 */
export interface SetupAnswer extends NoSecret {
  readonly session: SessionAnswer;
  /** Offered for pairing: the carried address, if there is one (C). */
  readonly url: PlainText | null;
  readonly templates: readonly TemplateChoice[];
}

/**
 * `POST .../login/show` (C, E): the only answer with a password. `still_kept` is always true:
 * showing a login never deletes it. From 2.5. For 3.2 and the screens.
 */
export interface LoginShown {
  readonly name: PlainText;
  readonly password: Secret;
  readonly public_url: PlainText | null;
  readonly still_kept: true;
}

/** One row of a list answer (E: "results"). From 2.3 and 3.2. For the screens. */
export interface ItemResult {
  readonly person_id: PersonId | null;
  readonly account: AccountId | null;
  readonly work: WorkFact | null;
  /** Work that this answer cancelled: a waiting last copy of an account that went to another. */
  readonly cancelled: readonly WorkId[];
  readonly refusal: Refusal<RouteCode> | null;
}

// --- routes ----------------------------------------------------------------------------------

/** Every route (E, table). From 0.2. For 1.6 (route-list test), 3.2, 3.3 and the screens. */
export const ROUTES = [
  'GET /api/session',
  'POST /api/login',
  'POST /api/logout',
  'GET /api/setup',
  'POST /api/setup/connect',
  'POST /api/setup/complete',
  'GET /api/state',
  'GET /api/people/:id',
  'GET /api/history',
  'POST /api/refresh',
  'POST /api/people',
  'POST /api/people/:id/make-accounts',
  'POST /api/people/:id/move',
  'POST /api/people/:id/end-emby',
  'POST /api/people/:id/turn-off',
  'POST /api/people/:id/turn-on',
  'POST /api/people/:id/keep',
  'POST /api/people/:id/leave',
  'POST /api/people/:id/not-theirs',
  'POST /api/people/:id/login/send',
  'POST /api/people/:id/login/show',
  'POST /api/people/:id/login/received',
  'POST /api/work/:id/check',
  'POST /api/work/:id/again',
  'POST /api/work/:id/stop',
  'POST /api/group',
  'GET /api/matches',
  'POST /api/matches/accept',
  'POST /api/matches/no',
  'POST /api/matches/not-in-discord',
  'GET /api/settings',
  'PUT /api/settings/jellyfin',
  'PUT /api/settings/emby',
  'PUT /api/settings/discord',
  'PUT /api/settings/plans',
  'PUT /api/settings/backups',
  'PUT /api/settings/switches',
  'POST /api/settings/emby/disconnect',
  'POST /api/settings/emby/forget',
  'POST /api/settings/discord/look',
  'POST /api/backups/run',
  'POST /api/backups/release',
  'GET /health',
] as const;

/** One of them (E). From 0.2. For 1.6, 3.2 and the screens. */
export type Route = (typeof ROUTES)[number];

/**
 * The routes that act on an existing person, account, work item, the matching list or a settings
 * row, and so carry `seen` (E). `POST /api/group` has one for each person in its list. No other
 * route has it. From 0.2. For 3.2 (each has a `changed` test) and the screens.
 */
export const SEEN_ROUTES = [
  'POST /api/people/:id/make-accounts',
  'POST /api/people/:id/move',
  'POST /api/people/:id/end-emby',
  'POST /api/people/:id/turn-off',
  'POST /api/people/:id/turn-on',
  'POST /api/people/:id/keep',
  'POST /api/people/:id/leave',
  'POST /api/people/:id/not-theirs',
  'POST /api/people/:id/login/send',
  'POST /api/people/:id/login/show',
  'POST /api/people/:id/login/received',
  'POST /api/work/:id/check',
  'POST /api/work/:id/again',
  'POST /api/work/:id/stop',
  'POST /api/group',
  'POST /api/matches/accept',
  'POST /api/matches/no',
  'POST /api/matches/not-in-discord',
  'PUT /api/settings/jellyfin',
  'PUT /api/settings/emby',
  'PUT /api/settings/discord',
  'PUT /api/settings/plans',
  'PUT /api/settings/backups',
  'PUT /api/settings/switches',
  'POST /api/settings/emby/disconnect',
  'POST /api/settings/emby/forget',
] as const satisfies readonly Route[];

/** One of them (E). From 0.2. For 3.2 and the screens. */
export type SeenRoute = (typeof SEEN_ROUTES)[number];

interface HasSeen {
  readonly seen: Seen;
}

interface MakesWork extends HasSeen {
  readonly request_id: PlainText;
}

/** What stands after the `?` of a route; null is left out (E). From the screens. For 3.2. */
export interface RouteQueries {
  'GET /api/state': { readonly seen: Seen | null };
  'GET /api/history': {
    readonly before: HistoryId | null;
    readonly person: PersonId | null;
    readonly find: PlainText | null;
  };
}

/** One person with the `seen` the owner saw, for a list (E). From the screens. For 2.3 and 3.2. */
export interface PersonSeen extends HasSeen {
  readonly person_id: PersonId;
}

/**
 * The body of each route that changes something (E). `:id` is in the address. For work, `seen` is
 * that of its person. A secret that is null keeps the saved one. An account is named by our own
 * `accounts.id`. DECISION: `make-accounts` takes the slots, which says both "how many" and "one
 * slot". From the screens. For 1.6, 2.3 to 2.7 and 3.2.
 */
export interface RouteBodies {
  'POST /api/login': { readonly name: PlainText; readonly password: Secret };
  'POST /api/setup/connect': { readonly url: PlainText; readonly key: Secret };
  'POST /api/setup/complete': {
    readonly template_id: ServerAccountId<'jellyfin'> | null;
    readonly public_url: PlainText | null;
  };
  /**
   * Sent twice, it answers with the same person and work; with another name `different_request`.
   */
  'POST /api/people': { readonly request_id: PlainText; readonly name: PlainText };
  'POST /api/people/:id/make-accounts': MakesWork & { readonly accounts: readonly NewAccount[] };
  'POST /api/people/:id/move': MakesWork & { readonly pairs: readonly MovePair[] };
  'POST /api/people/:id/end-emby': MakesWork & { readonly pairs: readonly Pair[] };
  /**
   * While `lost_plan` is asked about them, only the accounts that question lists are accepted; any
   * other is refused with `changed`. The server works out who turned them off; the body cannot say
   * it (F).
   */
  'POST /api/people/:id/turn-off': MakesWork & { readonly accounts: readonly AccountId[] };
  'POST /api/people/:id/turn-on': MakesWork & { readonly accounts: readonly AccountId[] };
  'POST /api/people/:id/keep': MakesWork & { readonly keep: Keep };
  'POST /api/people/:id/leave': HasSeen &
    (
      | { readonly question: Exclude<LeavableQuestion, 'work_stopped'> }
      | { readonly question: 'work_stopped'; readonly work_id: WorkId }
    );
  'POST /api/people/:id/not-theirs': HasSeen & { readonly account: AccountId };
  'POST /api/people/:id/login/send': MakesWork & { readonly account: AccountId<'jellyfin'> };
  'POST /api/people/:id/login/show': HasSeen & { readonly account: AccountId<'jellyfin'> };
  'POST /api/people/:id/login/received': HasSeen & { readonly account: AccountId<'jellyfin'> };
  'POST /api/work/:id/check': HasSeen;
  /** `names` only after a name code; otherwise null. */
  'POST /api/work/:id/again': HasSeen & { readonly names: readonly NewAccount[] | null };
  'POST /api/work/:id/stop': HasSeen;
  'POST /api/group': { readonly request_id: PlainText; readonly people: readonly PersonSeen[] } & (
    | { readonly question: 'lost_plan'; readonly answer: 'turn_off' | 'leave' }
    | { readonly question: 'many_new'; readonly answer: 'leave' }
  );
  'POST /api/matches/accept': HasSeen & {
    readonly links: readonly {
      readonly account: AccountId;
      readonly person_id: PersonId;
      readonly slot: Slot;
    }[];
  };
  'POST /api/matches/no': HasSeen & { readonly account: AccountId; readonly person_id: PersonId };
  'POST /api/matches/not-in-discord': HasSeen & { readonly accounts: readonly AccountId[] };
  'PUT /api/settings/jellyfin': HasSeen & {
    readonly url: PlainText;
    readonly key: Secret | null;
    readonly public_url: PlainText | null;
    readonly template_id: ServerAccountId<'jellyfin'> | null;
  };
  'PUT /api/settings/emby': HasSeen & { readonly url: PlainText; readonly key: Secret | null };
  'PUT /api/settings/discord': HasSeen & {
    readonly on: boolean;
    readonly token: Secret | null;
    readonly server_id: DiscordId | null;
  };
  'PUT /api/settings/plans': HasSeen & PlanSettings;
  'PUT /api/settings/backups': HasSeen & BackupSettings;
  'PUT /api/settings/switches': HasSeen & { readonly switch: Switch; readonly on: boolean };
  'POST /api/settings/emby/disconnect': HasSeen;
  'POST /api/settings/emby/forget': HasSeen & { readonly server_id: ServerId<'emby'> };
  'POST /api/settings/discord/look': {
    readonly token: Secret | null;
    readonly server_id: DiscordId | null;
  };
  'POST /api/backups/run': { readonly file: NightlyFile };
  'POST /api/backups/release': { readonly attempt: PlainText };
}

/**
 * The successful answer of each route (E). Work is answered with 202. From 1.6 and 3.2. For 3.3 and
 * the screens.
 */
export interface RouteAnswers {
  'GET /api/session': SessionAnswer;
  'POST /api/login': SessionAnswer;
  'POST /api/logout': SessionAnswer;
  'GET /api/setup': SetupAnswer;
  'POST /api/setup/connect': SetupAnswer;
  'POST /api/setup/complete': SessionAnswer;
  'GET /api/state': StateAnswer;
  'GET /api/people/:id': PersonAnswer;
  'GET /api/history': { readonly history: readonly HistoryLine[]; readonly more: boolean };
  /** The state as it is after the three readings. */
  'POST /api/refresh': StateAnswer;
  'POST /api/people': { readonly person: PersonAnswer; readonly work: WorkFact };
  'POST /api/people/:id/make-accounts': WorkFact;
  'POST /api/people/:id/move': WorkFact;
  'POST /api/people/:id/end-emby': WorkFact;
  'POST /api/people/:id/turn-off': WorkFact;
  'POST /api/people/:id/turn-on': WorkFact;
  'POST /api/people/:id/keep': { readonly person: PersonAnswer; readonly work: WorkFact | null };
  'POST /api/people/:id/leave': PersonAnswer;
  'POST /api/people/:id/not-theirs': PersonAnswer;
  'POST /api/people/:id/login/send': WorkFact;
  'POST /api/people/:id/login/show': LoginShown;
  'POST /api/people/:id/login/received': PersonAnswer;
  'POST /api/work/:id/check': WorkFact;
  'POST /api/work/:id/again': WorkFact;
  'POST /api/work/:id/stop': WorkFact;
  'POST /api/group': { readonly results: readonly ItemResult[] };
  'GET /api/matches': MatchesAnswer;
  'POST /api/matches/accept': { readonly results: readonly ItemResult[] };
  'POST /api/matches/no': MatchesAnswer;
  'POST /api/matches/not-in-discord': MatchesAnswer;
  'GET /api/settings': SettingsAnswer;
  'PUT /api/settings/jellyfin': SettingsAnswer;
  'PUT /api/settings/emby': SettingsAnswer;
  'PUT /api/settings/discord': SettingsAnswer;
  'PUT /api/settings/plans': SettingsAnswer;
  'PUT /api/settings/backups': SettingsAnswer;
  'PUT /api/settings/switches': SettingsAnswer;
  'POST /api/settings/emby/disconnect': SettingsAnswer;
  'POST /api/settings/emby/forget': SettingsAnswer;
  'POST /api/settings/discord/look': DiscordFound;
  'POST /api/backups/run': BackupStatus;
  'POST /api/backups/release': BackupStatus;
  'GET /health': { readonly status: 'ok' };
}

/** The possible answers of each question (F, table). From 0.2. For 2.2, 3.2 and the screens. */
export const QUESTION_ANSWERS = {
  login_undelivered: ['send', 'show', 'received'],
  qualifies_again: ['turn_on', 'leave'],
  paid_but_off: ['turn_on', 'leave'],
  lost_plan: ['give_free', 'turn_off', 'leave', 'open_one'],
  many_new: ['leave', 'open_one'],
  accounts_owed: ['make_accounts', 'leave'],
  whose_account: ['go_to_matches'],
  /** A new copy after one that was not clean is `copy`: the pair does not count as copied. */
  work_stopped: ['check', 'again', 'another_name', 'copy', 'leave'],
  backup_stuck: ['release', 'run'],
} as const satisfies Record<QuestionCode, readonly AnswerCode[]>;

/** The possible answers of one question (F). From 0.2. For 2.2 and the screens. */
export type AnswerOf<C extends QuestionCode> = (typeof QUESTION_ANSWERS)[C][number];

/**
 * The route behind each `next` and `by_hand` code (E, "Used by"). From 0.2. For 3.2, 3.3 and the
 * screens.
 */
export const ACTION_ROUTES = {
  say_whose: 'GET /api/matches',
  make_jellyfin: 'POST /api/people/:id/move',
  copy: 'POST /api/people/:id/move',
  copy_again: 'POST /api/people/:id/move',
  end_emby: 'POST /api/people/:id/end-emby',
  make_accounts: 'POST /api/people/:id/make-accounts',
  copy_once_more: 'POST /api/people/:id/move',
  turn_on: 'POST /api/people/:id/turn-on',
  turn_off: 'POST /api/people/:id/turn-off',
  give_free: 'POST /api/people/:id/keep',
  keep_if_plan_ends: 'POST /api/people/:id/keep',
  end_free: 'POST /api/people/:id/keep',
  not_theirs: 'POST /api/people/:id/not-theirs',
  stop_work: 'POST /api/work/:id/stop',
} as const satisfies Record<NextCode | ByHandCode, Route>;
