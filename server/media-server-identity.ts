import { createHash } from 'node:crypto';
import { MediaError, ServiceError } from './errors.js';
import { normalizeJellyfinUrl } from './jellyfin-auth.js';
import type { ClientFactory, MediaKind, MediaUser, MediaAPI } from './media.js';
import type { MediaOwnership } from './media-ownership.js';
import type { MigrationSourceBinding } from './service.js';
import type { Store } from './store.js';
import type { Settings } from './types.js';

export interface ServerIdentity {
  id: string;
  address: string;
  /** Original scope key for legacy indexes and encrypted records. Never used for requests. */
  storage: string;
}
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const endpoint = (kind: MediaKind, settings: Settings) =>
  settings[`${kind}_url`] ? normalizeJellyfinUrl(settings[`${kind}_url`]) : '';
const validId = (id: unknown): id is string =>
  typeof id === 'string' && !!id && id.length <= 512 && id.trim() === id;

export class MigrationSourceVerificationError extends ServiceError {}
export function assertMigrationSource(
  binding: MigrationSourceBinding,
  serverId: unknown,
  account: MediaUser,
) {
  if (
    serverId !== binding.server_id ||
    account.Id !== binding.user_id ||
    account.Name !== binding.username
  )
    throw new MigrationSourceVerificationError(
      'The reviewed Emby server or source account changed. Prepare a new migration review.',
    );
}
export function migrationSourceScope(store: Store, settings: Settings, serverId: string) {
  return digest([store.relationshipUrl('emby', settings), serverId]);
}

export function readServerIdentity(store: Store, kind: MediaKind): ServerIdentity | null {
  const row = store.db
    .prepare('SELECT encrypted FROM media_server_identities WHERE kind=?')
    .get(kind);
  if (!row) {
    // Authentication was already ID-bound before relationship scopes existed.
    const auth = kind === 'jellyfin' ? store.authState() : null;
    if (auth?.kind !== 'configured' || !validId(auth.serverId)) return null;
    const address = normalizeJellyfinUrl(auth.serverUrl);
    return { id: auth.serverId, address, storage: address };
  }
  const value = store.decrypt<ServerIdentity & { kind: MediaKind }>(row.encrypted as Uint8Array);
  if (
    value.kind !== kind ||
    !validId(value.id) ||
    normalizeJellyfinUrl(value.address) !== value.address ||
    normalizeJellyfinUrl(value.storage) !== value.storage
  )
    throw new ServiceError('The saved media server identity could not be verified.');
  return { id: value.id, address: value.address, storage: value.storage };
}

function remember(store: Store, kind: MediaKind, identity: ServerIdentity) {
  if (!validId(identity.id) || !identity.address || !identity.storage)
    throw new ServiceError('The media server identity could not be verified.');
  store.db
    .prepare('INSERT OR REPLACE INTO media_server_identities VALUES (?,?)')
    .run(kind, store.encrypt({ kind, ...identity }));
}

// A pre-upgrade installation may disconnect while its original server is down.
// Keep its last endpoint separately until we can prove the identity. The anchor
// is not a verified ID, and cannot authorize a move or any account operation.
function legacyAddress(store: Store) {
  const row = store.db
    .prepare("SELECT encrypted FROM media_server_identities WHERE kind='unverified_emby'")
    .get();
  if (!row) return '';
  const value = store.decrypt<{ address: string }>(row.encrypted as Uint8Array);
  return normalizeJellyfinUrl(value.address);
}
export function disconnectEmby(store: Store, previous: Settings) {
  if (!previous.emby_url || store.serverIdentity('emby')) return;
  try {
    const id = legacyEmbyId(store, previous);
    if (id) return bindEmby(store, previous, previous, id);
  } catch (error) {
    if (!(error instanceof MigrationSourceVerificationError)) throw error;
  }
  if (previous.emby_api_key || hasLegacyRelationships(store))
    store.db
      .prepare("INSERT OR IGNORE INTO media_server_identities VALUES ('unverified_emby',?)")
      .run(store.encrypt({ address: endpoint('emby', previous) }));
}
function hasLegacyRelationships(store: Store) {
  return !!store.db
    .prepare(
      'SELECT 1 FROM user_mappings UNION ALL SELECT 1 FROM account_profiles UNION ALL SELECT 1 FROM media_ownership LIMIT 1',
    )
    .get();
}

export function relationshipUrl(store: Store, kind: MediaKind, settings: Settings) {
  const address = endpoint(kind, settings);
  const identity = store.serverIdentity(kind);
  if (!address) return kind === 'emby' ? (identity?.storage ?? legacyAddress(store)) : '';
  if (!identity || identity.address !== address) return address;
  if (kind === 'jellyfin') {
    const auth = store.authState();
    if (
      auth?.kind !== 'configured' ||
      auth.serverId !== identity.id ||
      normalizeJellyfinUrl(auth.serverUrl) !== address
    )
      return address;
  }
  return identity.storage;
}

/** Pairing revalidates the previous server ID. Never alias two different IDs. */
export function pairJellyfin(
  store: Store,
  previous: Settings,
  previousId: string | undefined,
  id: string,
  serverUrl: string,
) {
  const existing = store.serverIdentity('jellyfin');
  const address = normalizeJellyfinUrl(serverUrl);
  const storage =
    existing?.id === id
      ? existing.storage
      : !existing && previousId === id && previous.jellyfin_url
        ? endpoint('jellyfin', previous)
        : address;
  remember(store, 'jellyfin', { id, address, storage });
}

function changed(): never {
  throw new MigrationSourceVerificationError(
    'The reviewed Emby server changed. Restore the original Emby connection before using saved accounts.',
  );
}

// The most recent authenticated capture can corroborate legacy records. Conflicts
// must block source workflows while leaving the rest of the application available.
const retainedSources = new WeakMap<Store, { address: string; id: string }>();
export function restoreCapturedIdentity(store: Store, settings: Settings, id: string) {
  retainedSources.set(store, { address: endpoint('emby', settings), id });
  try {
    store.assertMediaIdentity('emby', settings, id);
  } catch (error) {
    if (!(error instanceof MigrationSourceVerificationError)) throw error;
  }
}

/** Pre-upgrade proof can come from exact approved owners or pinned migration
 * requests. Match the original scope and authenticated ID, never names. Read
 * only these compact records once, without opening historical job reports. */
function legacyEmbyId(store: Store, settings: Settings): string | undefined {
  const address = endpoint('emby', settings) || legacyAddress(store);
  if (!address) return;
  const auth = store.authState();
  const scope = digest([
    settings.discord_guild_id ?? '',
    address,
    store.relationshipUrl('jellyfin', settings),
    auth?.kind === 'configured' ? auth.serverId : null,
  ]);
  let id: string | undefined;
  function accept(serverId: string) {
    if (!validId(serverId) || (id && id !== serverId)) changed();
    id = serverId;
  }
  const retained = retainedSources.get(store);
  if (retained?.address === address) accept(retained.id);
  for (const row of store.db.prepare('SELECT id,encrypted FROM media_ownership').iterate()) {
    const owner = store.decrypt<MediaOwnership>(row.encrypted as Uint8Array);
    if (owner.kind !== 'emby' || owner.scope !== scope) continue;
    if (row.id !== digest([scope, owner.kind, owner.server_id, owner.account_id])) changed();
    accept(owner.server_id);
  }
  for (const row of store.db
    .prepare(
      `SELECT source_scope,encrypted FROM migration_submissions
    JOIN migration_source_bindings USING(job_id) WHERE source_scope IS NOT NULL`,
    )
    .iterate()) {
    const value = store.decrypt<{ bindings: Record<string, MigrationSourceBinding> }>(
      row.encrypted as Uint8Array,
    );
    for (const binding of Object.values(value.bindings))
      if (row.source_scope === digest([address, binding.server_id])) accept(binding.server_id);
  }
  return id;
}

export function bindEmby(store: Store, previous: Settings, settings: Settings, id: string) {
  const known = store.serverIdentity('emby');
  const expected = known?.id ?? legacyEmbyId(store, previous);
  if (!validId(id) || (expected && expected !== id)) changed();
  const address = endpoint('emby', settings);
  const anchor = legacyAddress(store);
  if (!known && !expected && anchor && anchor !== address) changed();
  remember(store, 'emby', {
    id,
    address,
    storage: known?.storage ?? (anchor || endpoint('emby', previous) || address),
  });
  if (anchor)
    store.db.prepare("DELETE FROM media_server_identities WHERE kind='unverified_emby'").run();
}

/** Only accept IDs supplied by authenticated media adapters. A stale request
 * must never establish a new binding for a different connection. */
export function assertMediaIdentity(
  store: Store,
  kind: MediaKind,
  settings: Settings,
  id: unknown,
) {
  const identity = store.serverIdentity(kind);
  const address = endpoint(kind, settings);
  if (kind === 'jellyfin') {
    const auth = store.authState();
    if (
      !validId(id) ||
      (identity && (id !== identity.id || identity.address !== address)) ||
      (auth?.kind === 'configured' &&
        (auth.serverId !== id || normalizeJellyfinUrl(auth.serverUrl) !== address))
    )
      throw new ServiceError('The paired Jellyfin server changed. Restore its connection.');
    return;
  }
  if (!validId(id)) changed();
  if (identity) {
    if (identity.id !== id || identity.address !== address) changed();
    return;
  }
  const current = store.settings();
  if (endpoint(kind, current) !== address || current.emby_api_key !== settings.emby_api_key)
    changed();
  bindEmby(store, current, settings, id);
}

async function probeEmby(factory: ClientFactory, settings: Settings): Promise<string> {
  const client = factory(settings.emby_url, settings.emby_api_key, 'emby');
  try {
    const info = await client.systemInfo({ signal: AbortSignal.timeout(10_000), retry: false });
    if (!validId(info.Id)) throw new Error();
    return info.Id;
  } catch {
    throw new ServiceError('Could not verify the Emby server. Confirm the address and API key.');
  } finally {
    await client.close();
  }
}

/** Return proof, without changing the durable binding until the settings
 * revision and authenticated session have been checked again. */
export async function verifyEmbyEdit(
  store: Store,
  factory: ClientFactory,
  previous: Settings,
  settings: Settings,
): Promise<string | undefined> {
  if (!settings.emby_url) return;
  const anchor = legacyAddress(store);
  const previousAddress = anchor || endpoint('emby', previous);
  const moving = !!previousAddress && previousAddress !== endpoint('emby', settings);
  if (!moving && !settings.emby_api_key) return;
  let expected = store.serverIdentity('emby')?.id ?? legacyEmbyId(store, previous);
  if (!settings.emby_api_key) {
    if (moving && (expected || anchor || previous.emby_api_key || hasLegacyRelationships(store)))
      throw new ServiceError('Provide the Emby API key to verify this address.');
    return;
  }
  if (moving && !expected) {
    if (previous.emby_api_key && !anchor) {
      try {
        expected = await probeEmby(factory, previous);
      } catch {
        // A never-connected installation can have a saved typo and nothing
        // to carry over. Always verify the new endpoint, and require the old
        // identity whenever an existing relationship could be inherited.
        if (hasLegacyRelationships(store))
          throw new ServiceError('Reconnect the original Emby server before changing its address.');
      }
    } else if (anchor || hasLegacyRelationships(store))
      throw new ServiceError('Verify the original Emby address before moving saved accounts.');
  }
  const id = await probeEmby(factory, settings);
  if (expected && id !== expected) changed();
  return id;
}

export async function verifiedRoster(
  store: Store,
  settings: Settings,
  kind: MediaKind,
  client: MediaAPI,
  servers?: Partial<Record<MediaKind, string>>,
) {
  const users = await client.users();
  const { Id } = await client.systemInfo();
  store.assertMediaIdentity(kind, settings, Id);
  if (servers && validId(Id)) servers[kind] = Id;
  return users;
}
export async function verifiedRosters(
  settings: Settings,
  read: (kind: MediaKind, servers: Partial<Record<MediaKind, string>>) => Promise<MediaUser[]>,
) {
  const servers: Partial<Record<MediaKind, string>> = {};
  const fetchUsers = async (kind: MediaKind): Promise<[MediaUser[], string | null]> => {
    if (!settings[`${kind}_url`] || !settings[`${kind}_api_key`]) return [[], null];
    try {
      return [await read(kind, servers), null];
    } catch (error) {
      if (error instanceof MediaError || error instanceof ServiceError) return [[], error.message];
      throw error;
    }
  };
  const [emby, jellyfin] = await Promise.all([fetchUsers('emby'), fetchUsers('jellyfin')]);
  const errors: Record<string, string> = {};
  if (emby[1]) errors.emby = emby[1];
  if (jellyfin[1]) errors.jellyfin = jellyfin[1];
  return { emby: emby[0], jellyfin: jellyfin[0], errors, servers };
}
