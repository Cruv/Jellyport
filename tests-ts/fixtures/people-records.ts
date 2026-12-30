/** Invented records for the tests of `server/people/`. */
import type {
  AccountOn,
  CopySource,
  FileReady,
  Person,
  RecordsView,
  StoredCopy,
} from '../../server/contracts.js';
import type {
  AccountId,
  CopyCounts,
  DiscordId,
  PersonId,
  PlanId,
  PlanSettings,
  ServerAccountId,
  ServerId,
} from '../../server/http/answers.js';

export const T0 = '2030-01-01T00:00:00.000Z';
export const T1 = '2030-01-02T00:00:00.000Z';
export const T2 = '2030-01-03T00:00:00.000Z';

export const role = (name: string) => `role-${name}` as DiscordId;
export const plan = (name: string) => name as PlanId;
export const personId = (id: number) => id as PersonId;
export const embyId = (id: number) => id as AccountId<'emby'>;
export const jellyfinId = (id: number) => id as AccountId<'jellyfin'>;
export const EMBY_SERVER = 'emby-server' as ServerId<'emby'>;
export const JELLYFIN_SERVER = 'jellyfin-server' as ServerId<'jellyfin'>;
export const onEmby = (id: string) => id as ServerAccountId<'emby'>;
export const onJellyfin = (id: string) => id as ServerAccountId<'jellyfin'>;

export const PLANS: PlanSettings = {
  required_role_ids: [role('verified'), role('tos')],
  plans: [
    { id: plan('sloop'), name: 'Sloop', role_id: role('sloop'), slots: 1 },
    { id: plan('brigantine'), name: 'Brigantine', role_id: role('brigantine'), slots: 2 },
    { id: plan('galleon'), name: 'Galleon', role_id: role('galleon'), slots: 3 },
    { id: plan('dinghy'), name: 'Dinghy', role_id: null, slots: 1 },
  ],
};
export const PAID = [role('verified'), role('tos'), role('brigantine')];

export const person = (change: Partial<Person> = {}): Person => ({
  id: personId(1),
  discord_id: 'member-1' as DiscordId,
  name: 'river',
  nickname: null,
  display_name: null,
  joined_at: T0,
  name_changed_at: null,
  in_server: true,
  roles: PAID,
  keep: 'plan',
  plan: plan('brigantine'),
  plan_was: null,
  plan_smaller: false,
  plan_smaller_accounts: null,
  plan_changed_at: null,
  qualifies: true,
  qualifies_changed_at: null,
  ever_qualified: true,
  created_at: T0,
  request_id: null,
  ...change,
});

/** The Emby account 10 of person 1, on, in slot 1. */
export const emby = (change: Partial<AccountOn<'emby'>> = {}) =>
  ({
    id: embyId(10),
    server: 'emby',
    server_id: EMBY_SERVER,
    account_id: onEmby('e-river'),
    name: 'river',
    person_id: personId(1),
    slot: 1,
    linked_by: 'owner',
    set_up_at: T0,
    is_on: true,
    off_by: null,
    off_at: null,
    protected: false,
    last_seen_at: T0,
    missing_since: null,
    copied_from: null,
    copied_at: null,
    copy_facts: null,
    ...change,
  }) as AccountOn<'emby'>;

export const FROM_RIVER: CopySource = { server_id: EMBY_SERVER, account_id: onEmby('e-river') };
export const COUNTS: CopyCounts = {
  copied: 5,
  already_there: 2,
  unclear: 1,
  not_found: 3,
  not_written: 0,
};
export const copy = (change: Partial<StoredCopy> = {}): StoredCopy => ({
  from: FROM_RIVER,
  end: 'clean',
  at: T1,
  history_at: T0,
  counts: COUNTS,
  ...change,
});

/** The Jellyfin account 20 of person 1, on, in slot 1, with a clean copy from Emby account 10. */
export const jellyfin = (change: Partial<AccountOn<'jellyfin'>> = {}) =>
  ({
    id: jellyfinId(20),
    server: 'jellyfin',
    server_id: JELLYFIN_SERVER,
    account_id: onJellyfin('j-river'),
    name: 'river',
    person_id: personId(1),
    slot: 1,
    linked_by: 'made',
    set_up_at: T0,
    is_on: true,
    off_by: null,
    off_at: null,
    protected: false,
    last_seen_at: T0,
    missing_since: null,
    copied_from: FROM_RIVER,
    copied_at: T1,
    copy_facts: copy(),
    ...change,
  }) as AccountOn<'jellyfin'>;

export const READY: FileReady = {
  ready: true,
  id: 'file-1' as Extract<FileReady, { ready: true }>['id'],
  fingerprint: 'print-1',
  made_at: T0,
  import_began_at: T0,
};

export const records = (change: Partial<RecordsView> = {}): RecordsView => ({
  settings: {
    plans: PLANS,
    switches: {
      make: { on_since: null, ever_on: false },
      turn_off: { on_since: null, ever_on: false },
    },
    jellyfin: {
      connected: true,
      template_id: onJellyfin('j-template'),
      chosen_template_id: onJellyfin('j-template'),
    },
    emby: { connected: true },
    discord: { on: true, server_id: 'guild' as DiscordId },
  },
  people: [person()],
  accounts: [emby(), jellyfin()],
  not_theirs: [],
  answers: [],
  readings: { discord: null, emby: null, jellyfin: null },
  work: [],
  steps: [],
  logins: [],
  ...change,
});
