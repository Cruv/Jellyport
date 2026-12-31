/**
 * Every machine-readable code the server can return or record (decision E of
 * docs/rewrite/design/04-architecture.md). Codes only: the interface owns every sentence.
 *
 * - A code stands in exactly one tuple. A union that needs a code from another tuple refers to it.
 * - The letter after a comment is the section of the design that defines the code.
 * - States (`waiting`, `sent`, `held` ...) are not codes. They are in `server/http/answers.ts`.
 *
 * Only the manager edits this file after task 0.2.
 */

// ---------------------------------------------------------------------------------------------
// The three lists on a person

/** The nine kinds of question, `needs` (F). */
export const QUESTION_CODES = [
  'login_undelivered', // A login is kept and no open work will send it. F
  'qualifies_again', // The plan covers a slot that is off because of their plan. F
  'paid_but_off', // Qualifies, nothing is on, and this app did not turn it off. F
  'lost_plan', // Accounts are on that the plan does not cover. F
  'many_new', // Making accounts is held for more than three people. F
  'accounts_owed', // Fewer slots in use than the plan allows. F
  'whose_account', // Matching has unanswered accounts. F
  'work_stopped', // Work stopped, or has been checking for 30 minutes. F
  'backup_stuck', // A nightly file has no known result, or the last good one is too old. F
] as const;
export type QuestionCode = (typeof QUESTION_CODES)[number];

/** A step that carries this person forward. Not a request (H). */
export const NEXT_CODES = [
  'say_whose', // A guess is open about this person. H
  'make_jellyfin', // Make a Jellyfin account for an Emby account and copy into it. H
  'copy', // Copy between two accounts that do not count as copied. H
  'copy_again', // Copy once more while Emby is still on. H
  'end_emby', // Turn Emby off now, copy once more from the next file. H
] as const;
export type NextCode = (typeof NEXT_CODES)[number];

/** Possible, rarely needed (H). */
export const BY_HAND_CODES = [
  'make_accounts', // Make accounts without a copy. H
  'copy_once_more', // Copy after Emby has ended. H
  'turn_on', // Turn on the accounts named. H
  'turn_off', // Turn off the accounts named. H
  'give_free', // Give free access. H
  'keep_if_plan_ends', // Give free access to somebody who qualifies now. H
  'end_free', // End free access. H
  'not_theirs', // Unlink an account. H
  'stop_work', // Cancel waiting work, or stop a running copy. H
] as const;
export type ByHandCode = (typeof BY_HAND_CODES)[number];

/**
 * Answers to a question that are not already an action above (F, column "Answers").
 */
export const ANSWER_CODES = [
  'leave', // Leave it. The one stored answer. F
  'open_one', // Open one person; no request. F
  'go_to_matches', // Open "Whose account?"; no request. F
  'send', // Send the kept login. F
  'show', // Show the kept login. Never deletes it. C, F
  'received', // They have the login; it is deleted. C, F
  'check', // Read again to settle an unknown result. F
  'again', // Try again, from the first unfinished step. D, F
  'another_name', // Try again with another name, after a name code. D, F
  'run', // Make or read the nightly file now. F
  'release', // Give up a Jellyfin backup whose result is not known. F
] as const;
/** What an answer button does: an own answer, or an action that a list on the person also has. */
export type AnswerCode =
  | (typeof ANSWER_CODES)[number]
  | Extract<NextCode, 'copy'>
  | Extract<ByHandCode, 'turn_on' | 'turn_off' | 'give_free' | 'make_accounts'>;

/**
 * Why `lost_plan` is asked (F).
 * `held` is also a state of work and of a login; those are separate lists.
 */
export const LOST_PLAN_CODES = [
  'late', // The loss or the smaller plan is confirmed and nothing automatic will act. F
  'held', // Turn-off work is held by the pause. F
  'roles_changed', // They qualified before a new baseline and not at it. F
] as const;
export type LostPlanCode = (typeof LOST_PLAN_CODES)[number];

// ---------------------------------------------------------------------------------------------
// Refusals and results. The first list of errors in E, split by where a code can appear.

/** Only a route answers these. */
export const ROUTE_CODES = [
  'signed_out', // No sign-in, or it has ended. E
  'wrong_login', // Name or password is wrong. E
  'not_admin', // The person is not a Jellyfin administrator. E
  'too_many_tries', // Sign-in attempts are limited. E
  'bad_request', // A field is missing, unknown or of the wrong type. E
  'not_found', // No such person, account, work or route. E
  // Open work is `waiting`, `running` or `checking`, except held work and a waiting last copy. D, H
  'busy', // The person has open work, or something still uses what would be removed. D, E
  'different_request', // This `request_id` was used for other content. D
  'setup_needed', // Jellyfin is not paired yet. E
  'setup_local_only', // First setup is possible only from a local address. E
  'cross_site', // From another site or origin, or a change without the right request token. E
  'host_not_allowed', // This host name is not on the allowed list. E
  'newcomer', // A newcomer cannot be accepted in a list; also the reason of a guess. E, H
  'still_connected', // Forgetting a server needs the disconnect first. E
  'no_baseline', // A switch needs a baseline and a complete reading under 15 minutes old. F
  'demo', // Not possible in demo mode. E
] as const;

/** Only work and steps record these. */
export const WORK_CODES = [
  'name_appeared', // An account with this name appeared while ours was being made. D
  'account_not_new', // The answer to a make named an account that was already there. D
  'library_changed', // A title or its series is not what the Jellyfin file said. D
  'no_effect', // A later read shows that the request did nothing. D
  'message_refused', // Discord cannot message this user. D, G
  'copy_incomplete', // The read-back found something missing or different. D
  'nothing_copied', // No title matched although the Emby history has entries. C, D
  'stopped_by_owner', // The owner stopped it. Not a question. D
  'left_alone', // Automatic work was passed over because of "leave it". F
  'result_unknown', // It is not known whether the last request took effect. D, E
] as const;

/** Both a route and recorded work can carry these. */
export const SHARED_CODES = [
  // Also an action that the present state does not allow, such as Try again on an unknown result.
  'changed', // A fact this relied on is different now. Always 409 on a route. D, E
  'not_connected', // That service was never connected, or is switched off. E
  'media_offline', // Emby or Jellyfin is connected and did not answer. E
  'media_busy', // It answered and is busy with something that must finish first, such as a scan. E
  'media_refused', // Emby or Jellyfin answered 401 or 403. D, E
  'wrong_server', // Another server answers than the one linked. C, E
  'discord_offline', // Discord is connected and did not answer. E
  'discord_refused', // Discord refused the token or a permission. E
  'role_missing', // A chosen role does not exist in the Discord server. F
  'not_a_member', // The person is not in the Discord server. E, G
  'protected_account', // An administrator, the template, or the flag is missing. E, 4.1
  'no_template', // No template account is chosen. C, H
  'template_unusable', // The chosen template is off, an administrator, missing or unreadable. E
  'name_taken', // An account with this name exists. E, F
  'name_is_member', // The name is another Discord member's username. D
  'name_not_valid', // The name breaks the name rule. D
  'account_missing', // The account is gone from its server. D
  'not_set_up', // The account has no template applied and checked yet. C, E
  // Never means "the account is off": that is `jellyfin_not_ready` with `jellyfin_off`.
  'not_allowed_on', // The plan does not cover this slot, or neither a plan nor free access. E
  'not_linked', // The account is not linked to this person. E
  'jellyfin_not_ready', // Not fit for this copy or End Emby; the reason is in the facts. D
  'history_not_ready', // The Emby file cannot be used; the reason is in the facts. D
  'items_not_ready', // The Jellyfin file cannot be used; the reason is in the facts. D
  'marks_not_safe', // Jellyfin cannot change single marks safely. C, D
  'matching_open', // An account in "Whose account?" is unanswered. F
  'observe_only', // Refused by an observe-only start. E, J
  'unexpected', // Anything else. The log has the module, never the text. E
] as const;

export type SharedCode = (typeof SHARED_CODES)[number];
/** A code in a failed answer, `{ code, facts }` (E). */
export type RouteCode = (typeof ROUTE_CODES)[number] | SharedCode;
/** A code on stopped work, or on a step that is refused, unknown or not done (D). */
export type WorkCode = (typeof WORK_CODES)[number] | SharedCode;
export type RefusalCode = RouteCode | WorkCode;

/** The codes that `POST /api/work/:id/again` answers with another name (D, E). */
export type NameCode = Extract<
  WorkCode,
  'name_taken' | 'name_appeared' | 'name_is_member' | 'name_not_valid'
>;
/**
 * Automatic work that was passed over: recorded as finished, nothing sent, never a question (F).
 * `changed` is held work, or `waiting` work that has sent nothing, whose reason is gone: the
 * person's facts changed back, the switch was turned off, the Discord server or roles
 * changed, or Emby was disconnected.
 */
export type PassedOverCode = Extract<WorkCode, 'matching_open' | 'left_alone' | 'changed'>;
/** Why a reading is not complete, `readings.code` (C, F). */
export type ReadingCode = Extract<
  SharedCode,
  | 'media_offline'
  | 'media_refused'
  | 'wrong_server'
  | 'discord_offline'
  | 'discord_refused'
  | 'role_missing'
  | 'unexpected'
>;

/** Reasons inside `jellyfin_not_ready` (D, "Reasons in facts"). */
export const JELLYFIN_REASON_CODES = [
  'jellyfin_off', // The Jellyfin account is off. D
  'not_copied', // It does not count as copied from this Emby account. D
] as const;
export type JellyfinReasonCode =
  | (typeof JELLYFIN_REASON_CODES)[number]
  | Extract<QuestionCode, 'login_undelivered'>
  | Extract<WorkCode, 'nothing_copied' | 'not_set_up' | 'account_missing'>;

/**
 * Reasons inside `history_not_ready` and `items_not_ready`, and the part that Setup names when a
 * copy is not possible (B, D).
 */
export const FILE_REASON_CODES = [
  'helper_missing', // The backup helper is not running. B
  'folder_missing', // The shared folder is not set up. B
  'no_file', // No finished file yet. B
  'file_too_old', // Older than 48 hours. B
  'file_unreadable', // The file cannot be read. D
  'account_not_in_file', // This Emby account's history is not in the file. D
] as const;
export type FileReasonCode =
  (typeof FILE_REASON_CODES)[number] | Extract<SharedCode, 'wrong_server'>;

// ---------------------------------------------------------------------------------------------
// Facts without an answer

/**
 * Notices on a person or in matching (F, "Notices without an answer").
 */
export const NOTICE_CODES = [
  'protected_no_move', // An administrator's or the template's history cannot be moved. B
  'two_plan_roles', // Two plan roles change nothing. F
  'required_role_missing', // Has a plan role but not every required role. F
  'left_discord', // Was in the Discord server and is not now. F
  'work_checking', // A result is being settled by reading. F
  'last_copy_waiting', // Emby has ended; the last copy waits for the next file. D, F
  'account_off_elsewhere', // Somebody else turned the account off. C, F
] as const;
export type NoticeCode = (typeof NOTICE_CODES)[number] | Extract<SharedCode, 'account_missing'>;

/** Facts that Setup shows (C, E, F, G). */
export const SETUP_CODES = [
  'first_time', // This switch has never been turned on. F
  'no_public_address', // The login message will hold no address. G
  'server_id_disagreed', // The old database named two Jellyfin servers. C
  'emby_was_cleared', // The owner had removed an Emby address that was never verified. C
] as const;
export type SetupCode =
  | (typeof SETUP_CODES)[number]
  | Extract<SharedCode, 'no_template' | 'template_unusable' | 'role_missing' | 'wrong_server'>;

/**
 * What the first start found, `first_start` (C).
 */
export const FIRST_START_CODES = [
  'old_connections_unreadable', // Started as new; the old files are untouched. C
  'new_installation', // There was no old database, or it was never set up. C
  'connections_carried', // Old connections were read; the facts name each part. C
] as const;
export type FirstStartCode = (typeof FIRST_START_CODES)[number];

/**
 * Why the app refuses to start. Never in an answer: `server/startup.ts` (task 1.1) turns the `code`
 * of a `StartFailure` (`server/contracts.ts`) into its fixed message.
 */
export const START_FAILURE_CODES = [
  'key_missing', // The database exists without its key. C
  'key_does_not_fit', // The key cannot decrypt the `first_start` row. C
  'database_too_new', // `user_version` is higher than the code knows. C
  'no_space', // Not enough space to copy the old database. C
  'files_changed', // The old files changed while they were copied. C
  'demo_folder_refused', // Demo mode found a real database, old or new. C, J
  'demo_data_found', // A start that is not a demo found the folder of a demo. C, J
  'flag_invalid', // A variable that is `true` or `false` has another value. C, J
  'already_running', // Another process holds this data folder. 7, "One process per data folder"
  'lock_unusable', // `jellyport-1.lock` is not an empty ordinary file. 7, "One process per data folder"
  'data_dir_missing', // `JELLYPORT_DATA_DIR` is not set. C, K
  'allowed_hosts_invalid', // `JELLYPORT_ALLOWED_HOSTS` is not a list of host names. C
] as const;
export type StartFailureCode = (typeof START_FAILURE_CODES)[number];

/**
 * Why an account is guessed to be somebody's (H, 4.1 safeguard 5).
 */
export const GUESS_CODES = [
  'username_alike', // Equal when letter case and punctuation are ignored, and unique. H
  'nickname_alike', // The same, for the nickname. H
  'display_name_alike', // The same, for the display name. H
  'numbered_name', // `name_2` or `name_3`, for a slot they may have. H
] as const;
export type GuessCode =
  (typeof GUESS_CODES)[number] | Extract<(typeof ROUTE_CODES)[number], 'newcomer'>;

/**
 * One code for each kind of history line (C, "Who writes what").
 */
export const HISTORY_CODES = [
  // Written by server/readings.ts
  'person_joined', // First seen in Discord, or came back. F
  'person_left', // No longer in the Discord server. F
  'person_renamed', // Has another username. C
  'plan_changed', // Qualifies, or the plan, is different from before. F
  'account_renamed', // The account has another name on its server. F
  'account_gone', // The account is missing from a complete list. F
  'account_back', // A missing account is there again. F
  'account_protected', // It became an administrator or the template. F
  'account_on_by_others', // Somebody else turned it on. F
  'account_off_by_others', // Somebody else turned it off. F
  // Written by server/people/links.ts
  'person_added', // Somebody not in Discord was added. C, H
  'account_linked', // The owner said whose account it is. C
  'account_unlinked', // The owner said it is not theirs. C
  'guess_refused', // The owner said no to a guess. C
  'keep_changed', // Free access was given or ended. C, E
  'question_left', // The owner said "leave it". F
  // Written by server/work/
  'account_made', // An account was made and proved ours. D
  'account_turned_on', // This app turned it on. D
  'account_turned_off', // This app turned it off; the fact says why. D
  'history_copied', // A copy ended; the facts hold the counts. C, D
  'login_sent', // Discord confirmed the login message. G
  'login_not_sent', // The login message was refused, or its result is not known. G
  'login_shown', // The login was shown to the owner. C
  'login_received', // The owner said they have it. C
  'emby_off_message', // The result of the "Emby is off" message. D
  'work_ended', // Work stopped or was passed over; the fact is its code. D, F
  // Written by server/settings-service.ts and server/http/setup.ts
  'settings_saved', // One group of settings was saved. C
  'switch_changed', // A switch was turned on or off, by the owner or by a change. F
  'server_disconnected', // The key was erased; everything else stays. E
  'server_forgotten', // The records of a replaced server were removed. E
] as const;
export type HistoryCode = (typeof HISTORY_CODES)[number];

// ---------------------------------------------------------------------------------------------

/** Every tuple by kind. No code is in two of them (tests-ts/contracts.test.ts). */
export const CODE_GROUPS = {
  question: QUESTION_CODES,
  next: NEXT_CODES,
  by_hand: BY_HAND_CODES,
  answer: ANSWER_CODES,
  lost_plan: LOST_PLAN_CODES,
  route: ROUTE_CODES,
  work: WORK_CODES,
  shared: SHARED_CODES,
  jellyfin_reason: JELLYFIN_REASON_CODES,
  file_reason: FILE_REASON_CODES,
  notice: NOTICE_CODES,
  setup: SETUP_CODES,
  first_start: FIRST_START_CODES,
  start_failure: START_FAILURE_CODES,
  guess: GUESS_CODES,
  history: HISTORY_CODES,
} as const;

/** Every code. `frontend/src/words.ts` is typed by this list, without `start_failure` (H). */
export type Code = (typeof CODE_GROUPS)[keyof typeof CODE_GROUPS][number];
