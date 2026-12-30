/**
 * Reads the connections of a 0.45.0 or older installation (C, "Reading the old connections, once").
 * It gets an open copy of the old database and never touches the original. The table, row and field
 * of each value are in docs/rewrite/build/0.1-old-volume.md.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { SettingValues } from '../contracts.js';
import type { SecretCipher } from '../crypto.js';
import { normalizeJellyfinUrl } from '../jellyfin-auth.js';
import type {
  CarriedPart,
  DiscordId,
  FirstStart,
  FolderPair,
  MediaServer,
  Plan,
  PlanId,
  PlanSettings,
  Secret,
  ServerAccountId,
  ServerId,
  Slot,
  Time,
} from '../http/answers.js';

/** The old plans, with the numbers used when the old settings hold none (C, step 7). */
const DEFAULT_PLANS: readonly Plan[] = [
  { id: 'sloop' as PlanId, name: 'Sloop', role_id: null, slots: 1 },
  { id: 'brigantine' as PlanId, name: 'Brigantine', role_id: null, slots: 2 },
  { id: 'galleon' as PlanId, name: 'Galleon', role_id: null, slots: 3 },
];

/** What a database without any old connection starts with. Both switches are off, always (C). */
export function newInstallation(
  at: Time,
  code: 'new_installation' | 'old_connections_unreadable',
): SettingValues {
  return {
    signin: { state: 'pending' },
    jellyfin: {
      state: 'not_connected',
      url: null,
      key: null,
      server_id: null,
      key_name: null,
      public_url: null,
      template_id: null,
    },
    emby: { state: 'not_connected', url: null, key: null, server_id: null },
    discord: { on: false, token: null, application_id: null, server_id: null },
    plans: { required_role_ids: [], plans: DEFAULT_PLANS },
    switches: {
      make: { on_since: null, ever_on: false },
      turn_off: { on_since: null, ever_on: false },
    },
    backups: {
      jellyfin: { hour: 3, minute: 0 },
      emby_history: { hour: 5, minute: 0 },
      keep: 7,
    },
    folders: [],
    first_start: { code, at },
  };
}

type Fields = Readonly<Record<string, unknown>>;
type OldRow =
  { readonly state: 'absent' | 'unreadable' } | { readonly state: 'read'; readonly value: Fields };
type PartState = 'carried' | 'absent' | 'unreadable';

/** The rows are named here and nowhere else; no text from outside becomes part of a query. */
const ROWS = {
  settings: { table: 'settings', where: 'id = 1' },
  signin: { table: 'auth_state', where: 'id = 1' },
  jellyfin: { table: 'media_server_identities', where: "kind = 'jellyfin'" },
  emby: { table: 'media_server_identities', where: "kind = 'emby'" },
  unverified_emby: { table: 'media_server_identities', where: "kind = 'unverified_emby'" },
} as const;

function readRow(db: DatabaseSync, cipher: SecretCipher, name: keyof typeof ROWS): OldRow {
  const { table, where } = ROWS[name];
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
      return { state: 'absent' };
    const row = db.prepare(`SELECT encrypted FROM ${table} WHERE ${where}`).get();
    if (!row) return { state: 'absent' };
    return { state: 'read', value: fields(cipher.decrypt(row.encrypted as Uint8Array | string)) };
  } catch (error) {
    if (!isDamage(error)) throw error;
    return { state: 'unreadable' };
  }
}

/**
 * Whether an error says that the old data itself is no good. A full disk or a failed read says
 * nothing about the data: it stops the start, so that the next one tries again and nothing is lost.
 * 1, 11 and 26 are SQLite's codes for a wrong table, a damaged file and a file that is no database.
 */
export function isDamage(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('errcode' in error)) return true;
  return [1, 11, 26].includes(Number(error.errcode) & 0xff);
}

/** Thrown inside a part whose shape is wrong, and caught where the part is read. */
class WrongShape extends Error {}

function fields(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new WrongShape();
  return value as Fields;
}
/** Own fields only, so that a name like `constructor` finds nothing. Null counts as missing. */
function field(from: Fields, name: string): unknown {
  return Object.hasOwn(from, name) ? (from[name] ?? undefined) : undefined;
}
function list(from: Fields, name: string): readonly Fields[] {
  const value = field(from, name) ?? [];
  if (!Array.isArray(value)) throw new WrongShape();
  return value.map(fields);
}
/** An empty text is how the old app wrote "none". */
function text(from: Fields, name: string): string | null {
  const value = field(from, name) ?? '';
  if (typeof value !== 'string') throw new WrongShape();
  return value === '' ? null : value;
}
function requiredText(from: Fields, name: string): string {
  const value = text(from, name);
  if (value === null) throw new WrongShape();
  return value;
}
function address(from: Fields, name: string): string | null {
  const value = text(from, name);
  if (value === null) return null;
  try {
    return normalizeJellyfinUrl(value);
  } catch {
    throw new WrongShape();
  }
}
function discordId(from: Fields, name: string): DiscordId | null {
  const value = text(from, name);
  if (value !== null && !/^\d{1,30}$/.test(value)) throw new WrongShape();
  return value as DiscordId | null;
}
/** The same rule as the old `validId` (`server/media-server-identity.ts`). */
function serverId<S extends MediaServer>(from: Fields, name: string): ServerId<S> | null {
  const value = text(from, name);
  if (value !== null && (value.length > 512 || value.trim() !== value)) throw new WrongShape();
  return value as ServerId<S> | null;
}

/** Runs one part; a wrong shape loses this part and no other. */
function part<T>(read: () => T): T | 'unreadable' {
  try {
    return read();
  } catch (error) {
    if (error instanceof WrongShape) return 'unreadable';
    throw error;
  }
}

/** Everything step 8 keeps. Nothing else in the old database is looked at. */
export function readOldConnections(
  db: DatabaseSync,
  cipher: SecretCipher,
  at: Time,
): SettingValues {
  const settings = readRow(db, cipher, 'settings');
  const signin = readRow(db, cipher, 'signin');
  const auth = readSignIn(signin);
  if (settings.state === 'absent' && (signin.state === 'absent' || auth.state === 'pending'))
    return newInstallation(at, 'new_installation');

  const start = newInstallation(at, 'old_connections_unreadable');
  const from = <T>(read: (old: Fields) => T): T | 'unreadable' =>
    settings.state === 'unreadable'
      ? 'unreadable'
      : part(() => read(settings.state === 'read' ? settings.value : {}));

  const jellyfin = from((old) => readJellyfin(old, auth));
  const emby = from((old) => readEmby(old, readRow(db, cipher, 'emby')));
  const discord = from(readDiscord);
  const plans = from(readPlans);
  const folders = from(readFolders);
  // A key that is lost leaves nothing to sign in against, so the owner pairs Jellyfin again.
  const paired =
    auth.state === 'configured' && jellyfin !== 'unreadable' && jellyfin.state === 'connected';

  const state = (value: unknown, there: boolean): PartState =>
    value === 'unreadable' ? 'unreadable' : there ? 'carried' : 'absent';
  const parts: Record<CarriedPart, PartState> = {
    signin: paired
      ? 'carried'
      : auth.state === 'configured' || auth.state === 'unreadable'
        ? 'unreadable'
        : 'absent',
    jellyfin: state(jellyfin, jellyfin !== 'unreadable' && !!(jellyfin.url || jellyfin.key)),
    emby: state(emby, emby !== 'unreadable' && !!(emby.url || emby.key)),
    discord: state(
      discord,
      discord !== 'unreadable' && !!(discord.token || discord.application_id || discord.server_id),
    ),
    plans: state(plans, plans !== 'unreadable' && plans !== null),
    folders: state(folders, folders.length > 0),
  };
  const found = Object.values(parts);
  if (found.includes('unreadable') && !found.includes('carried')) return start;

  const first_start: FirstStart = {
    code: 'connections_carried',
    at,
    parts,
    emby_was_cleared:
      emby !== 'unreadable' &&
      !emby.url &&
      !emby.key &&
      readRow(db, cipher, 'emby').state === 'absent' &&
      readRow(db, cipher, 'unverified_emby').state !== 'absent',
    server_id_disagreed: disagrees(auth.server_id, readRow(db, cipher, 'jellyfin')),
  };
  return {
    ...start,
    signin: { state: paired ? 'configured' : 'pending' },
    jellyfin:
      jellyfin === 'unreadable'
        ? { ...start.jellyfin, state: 'not_connected', url: auth.url, server_id: auth.server_id }
        : jellyfin,
    emby: emby === 'unreadable' ? start.emby : emby,
    discord: discord === 'unreadable' ? start.discord : discord,
    plans: plans === 'unreadable' || plans === null ? start.plans : plans,
    folders: folders === 'unreadable' ? start.folders : folders,
    first_start,
  };
}

interface OldSignIn {
  readonly state: 'configured' | 'pending' | 'absent' | 'unreadable';
  readonly url: string | null;
  readonly server_id: ServerId<'jellyfin'> | null;
  readonly key_name: string | null;
}

function readSignIn(row: OldRow): OldSignIn {
  const nothing = { url: null, server_id: null, key_name: null };
  if (row.state !== 'read') return { state: row.state, ...nothing };
  const read = part((): OldSignIn => {
    const kind = field(row.value, 'kind');
    const url = address(row.value, 'serverUrl');
    if (kind === 'pending')
      return {
        state: 'pending',
        url,
        server_id: serverId<'jellyfin'>(row.value, 'previousServerId'),
        key_name: null,
      };
    const server_id = serverId<'jellyfin'>(row.value, 'serverId');
    if (kind !== 'configured' || !url || !server_id) throw new WrongShape();
    return { state: 'configured', url, server_id, key_name: text(row.value, 'apiKeyName') };
  });
  return read === 'unreadable' ? { state: 'unreadable', ...nothing } : read;
}

function readJellyfin(old: Fields, auth: OldSignIn): SettingValues['jellyfin'] {
  const saved = address(old, 'jellyfin_url');
  const key = text(old, 'jellyfin_api_key') as Secret | null;
  // Neither of these two decides whether the connection works, so a wrong one is only left out.
  // Setup then shows `no_public_address` or `no_template`.
  const public_url = part(() => address(old, 'jellyfin_public_url'));
  const template = part(() => text(old, 'template_user_id'));
  const rest = {
    key_name: key && auth.key_name,
    public_url: public_url === 'unreadable' ? null : public_url,
    template_id: (template === 'unreadable'
      ? null
      : template) as ServerAccountId<'jellyfin'> | null,
  };
  if (auth.state === 'configured') {
    const url = saved ?? auth.url;
    if (url && key && auth.server_id)
      return { state: 'connected', url, key, server_id: auth.server_id, ...rest };
  }
  // DECISION: while sign-in is not configured, Jellyfin has to be paired again and is not used
  // before that, also when address, key and server ID are all known. After a reset the owner may
  // have named a new address, and the old key is not sent there unasked.
  const url = auth.url ?? saved;
  return { state: 'not_connected', url, key, server_id: auth.server_id, ...rest };
}

function readEmby(old: Fields, identity: OldRow): SettingValues['emby'] {
  const url = address(old, 'emby_url');
  const key = text(old, 'emby_api_key') as Secret | null;
  if (!url && !key) return { state: 'not_connected', url: null, key: null, server_id: null };
  if (identity.state === 'unreadable') throw new WrongShape();
  let server_id: ServerId<'emby'> | null = null;
  if (identity.state === 'read') {
    if (field(identity.value, 'kind') !== 'emby') throw new WrongShape();
    // `storage` is an older address and is never used.
    if (url !== null && address(identity.value, 'address') === url)
      server_id = serverId<'emby'>(identity.value, 'id');
  }
  return url && key && server_id
    ? { state: 'connected', url, key, server_id }
    : { state: 'not_connected', url, key, server_id };
}

function readDiscord(old: Fields): SettingValues['discord'] {
  const enabled = field(old, 'discord_enabled') ?? false;
  if (typeof enabled !== 'boolean') throw new WrongShape();
  const token = text(old, 'discord_bot_token') as Secret | null;
  return {
    on: enabled && token !== null,
    token,
    application_id: discordId(old, 'discord_application_id'),
    server_id: discordId(old, 'discord_guild_id'),
  };
}

/** Null when the old settings say no more than the defaults: no roles and the usual three plans. */
function readPlans(old: Fields): PlanSettings | null {
  const roles = fields(field(old, 'onboarding_roles') ?? {});
  const roleOf = new Map(
    list(roles, 'tiers').map((tier) => [requiredText(tier, 'tier_id'), discordId(tier, 'role_id')]),
  );
  const tiers = list(old, 'membership_tiers');
  const plans = tiers.length
    ? tiers.map((tier): Plan => {
        const slots = field(tier, 'account_limit');
        if (slots !== 1 && slots !== 2 && slots !== 3) throw new WrongShape();
        return {
          id: requiredText(tier, 'id') as PlanId,
          name: requiredText(tier, 'name'),
          role_id: null,
          slots: slots satisfies Slot,
        };
      })
    : DEFAULT_PLANS;
  if (new Set(plans.map((plan) => plan.id)).size !== plans.length) throw new WrongShape();
  const required = ['verified_role_id', 'tos_role_id'].flatMap(
    (name) => discordId(roles, name) ?? [],
  );
  if (!roleOf.size && !required.length && JSON.stringify(plans) === JSON.stringify(DEFAULT_PLANS))
    return null;
  return {
    required_role_ids: [...new Set(required)],
    plans: plans.map((plan) => ({ ...plan, role_id: roleOf.get(plan.id) ?? null })),
  };
}

function readFolders(old: Fields): readonly FolderPair[] {
  return list(old, 'path_mappings').map((pair) => ({
    source: requiredText(pair, 'source'),
    target: requiredText(pair, 'target'),
  }));
}

/** The identity row is only a cross-check: `auth_state` wins, and Setup shows the disagreement. */
function disagrees(known: ServerId<'jellyfin'> | null, identity: OldRow): boolean {
  if (known === null || identity.state !== 'read') return false;
  const id = part(() => serverId<'jellyfin'>(identity.value, 'id'));
  return id !== 'unreadable' && id !== null && id !== known;
}
