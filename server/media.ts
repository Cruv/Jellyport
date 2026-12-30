import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  jellyfinLibraryConfigHash,
  type JellyfinLibraryConfigEntry,
} from './jellyfin-library-membership.js';
import { MediaError } from './errors.js';
import {
  parseJellyfinBackupManifest,
  parseJellyfinBackups,
  parseJellyfinBackupTasks,
  type JellyfinBackupManifest,
  type JellyfinBackupTask,
} from './jellyfin-backup-api.js';
import type { MediaReadOperation, MediaWorkload } from './media-workload.js';

export type MediaKind = 'emby' | 'jellyfin';
export type JsonObject = Record<string, unknown>;
/** Writable, non-derived fields accepted by Jellyfin's item user-data endpoint. */
export interface MediaUserDataPatch extends JsonObject {
  Played?: boolean;
  IsFavorite?: boolean;
  Likes?: boolean;
  PlaybackPositionTicks?: number;
  PlayCount?: number;
  LastPlayedDate?: string;
  Rating?: number;
}
export interface MigrationCapabilities {
  userData: boolean;
  privatePlaylists: boolean;
  /** Undefined when the API contract does not establish how repeats are stored. */
  playlistDuplicates?: boolean;
  appendPlaylistItems?: boolean;
}
export interface MigrationCapabilityProbe {
  serverId: string;
  userId: string;
  itemId: string;
}
export interface MediaItem extends JsonObject {
  Id: string;
  Name?: string;
  Type?: string;
  ProviderIds?: JsonObject;
  SeriesProviderIds?: JsonObject;
  SeriesId?: string;
  /** Display context only; never used to establish matching identity. */
  SeriesName?: string;
  ProductionYear?: number;
  Path?: string;
  UserData?: { Played?: boolean; [key: string]: unknown };
  /** Trusted backup-only membership. Never projected from a remote media DTO. */
  JellyportLibraryIds?: string[];
  /** Neutral library configuration binding for the trusted membership projection. */
  JellyportLibraryConfigHash?: string;
}
export interface MediaPlaylist extends MediaItem {
  Name: string;
  MediaType?: string;
}
export interface MediaUserImage {
  contentType: 'image/png' | 'image/jpeg';
  data: Uint8Array;
}
export interface MediaUser extends JsonObject {
  Id: string;
  Name: string;
  Policy?: JsonObject;
  Configuration?: JsonObject;
}
export interface MediaAPI {
  close(): Promise<void>;
  systemInfo(options?: { signal?: AbortSignal; retry?: boolean }): Promise<JsonObject>;
  /** Setup-only metadata. The setup reader validates both providers' folder lists. */
  libraryFolders?(signal: AbortSignal): Promise<unknown>;
  jellyfinBackups?(scope?: 'catalog-import'): Promise<JellyfinBackupManifest[]>;
  createJellyfinBackup?(): Promise<JellyfinBackupManifest>;
  jellyfinBackupTasks?(): Promise<JellyfinBackupTask[]>;
  users(): Promise<MediaUser[]>;
  user(id: string): Promise<MediaUser>;
  items(userId?: string): Promise<MediaItem[]>;
  createUser(name: string, password: string): Promise<MediaUser>;
  verifyCreatedAccount?(
    serverId: string,
    userId: string,
    username: string,
    generated: string,
  ): Promise<boolean>;
  /** Same-server account clone: only current, accessible played items, with bounded pages. */
  clonePlayedItems?(userId: string): Promise<MediaItem[]>;
  /** Rename an existing stable ID, preserving its freshly read configuration. */
  renameUser?(userId: string, name: string, configuration: JsonObject): Promise<void>;
  setPassword(id: string, password: string): Promise<void>;
  setPolicy(id: string, policy: JsonObject): Promise<void>;
  setConfiguration(id: string, configuration: JsonObject): Promise<void>;
  displayPreferences?(userId: string): Promise<JsonObject>;
  setDisplayPreferences?(userId: string, preferences: JsonObject): Promise<void>;
  markPlayed(userId: string, itemId: string, datePlayed?: string): Promise<void>;
  migrationItems?(userId?: string): Promise<MediaItem[]>;
  /** Reusable identity metadata. Never includes personal state. */
  catalogItems?(options?: CatalogReadOptions): Promise<MediaItem[]>;
  /** Complete state, read by explicit catalog IDs without a per-user library crawl. */
  migrationState?(
    userId: string,
    catalog: MediaItem[],
    scope?: 'complete' | 'watched_only' | 'played_favorites',
  ): Promise<MediaItem[]>;
  /** Fresh, access-scoped destination data for matched catalog candidates only. */
  destinationItems?(userId: string, candidates: MediaItem[]): Promise<MediaItem[]>;
  watchedItems?(userId: string): Promise<MediaItem[]>;
  migrationCapabilities?(probe?: MigrationCapabilityProbe): Promise<MigrationCapabilities>;
  updateUserData?(userId: string, itemId: string, patch: MediaUserDataPatch): Promise<void>;
  userData?(userId: string, itemId: string): Promise<MediaUserDataPatch>;
  markFavorite?(userId: string, itemId: string): Promise<void>;
  playlists?(userId: string): Promise<MediaPlaylist[]>;
  playlistItems?(playlistId: string, userId: string): Promise<MediaItem[]>;
  createPlaylist?(
    userId: string,
    name: string,
    mediaType?: string,
    ids?: string[],
  ): Promise<MediaPlaylist>;
  addPlaylistItems?(playlistId: string, userId: string, ids: string[]): Promise<void>;
  userImage?(userId: string): Promise<MediaUserImage | null>;
  setUserImage?(userId: string, image: MediaUserImage): Promise<void>;
}
export type ClientFactory = (url: string, apiKey: string, kind?: MediaKind) => MediaAPI;
export type FetchTransport = (url: string, init: RequestInit) => Promise<Response>;
export interface DestinationReadEvent {
  event: 'destination_read';
  operation: 'catalog' | 'user_views' | 'user_access' | 'user_state';
  outcome: 'completed' | 'failed' | 'canceled';
  duration_ms: number;
  items: number;
  attempts: number;
}
/** Aggregate preparation progress; no credentials, account IDs or playback details. */
export interface CatalogProgress {
  pages: number;
  items: number;
  elapsed_ms: number;
  last_page_ms: number;
}
export interface CatalogReadOptions {
  signal?: AbortSignal;
  onProgress?: (progress: CatalogProgress) => void;
}
interface CatalogReadContext {
  signal: AbortSignal;
  check(): void;
  page(items: number, durationMs: number): void;
}
export interface MediaClientOptions {
  transport?: FetchTransport;
  sleep?: (milliseconds: number) => Promise<unknown>;
  timeoutMs?: number;
  /** Idle time between successful destination catalog pages; zero is useful in synthetic tests. */
  catalogIdleMs?: number;
  /** One bounded destination catalog build, including matching metadata enrichment. */
  catalogDeadlineMs?: number;
  /** Can lower the 8 MiB response ceiling for constrained deployments and tests. */
  maxResponseBytes?: number;
  /** One shared governor for all live source migration reads. */
  workload?: MediaWorkload;
  /** Aggregate destination workload only; excludes credentials and item/user identities. */
  observeRead?: (event: DestinationReadEvent) => void;
}

/**
 * How long Jellyfin may take to answer the request for a backup. It answers when the backup is
 * finished, which takes minutes for a large library. For that request only.
 */
export const JELLYFIN_BACKUP_ANSWER_MS = 15 * 60_000;
/**
 * The way that one request is sent. The `fetch` of Node gives up by itself after 5 minutes without
 * an answer, and only another package could change that.
 */
const patientTransport: FetchTransport = (url, init) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = send(
      target,
      {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (incoming) => {
        try {
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers))
            for (const part of [value ?? []].flat()) headers.append(name, part);
          const status = incoming.statusCode!;
          const empty = [204, 205, 304].includes(status);
          if (empty) incoming.resume();
          resolve(
            new Response(empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>), {
              status,
              headers,
            }),
          );
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      },
    );
    outgoing.on('error', reject);
    // A router between the two would forget a connection that is silent for minutes.
    outgoing.setSocketKeepAlive(true, 30_000);
    outgoing.end(typeof init.body === 'string' ? init.body : undefined);
  });
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 1024 * 1024;
const MIGRATION_CONTRACT_TIMEOUT_MS = 5_000;
const USER_DATA_CONTRACT_ERROR =
  'Jellyfin does not expose a verified partial user-data contract at /api-docs/openapi.json.';
const PRIVATE_PLAYLIST_CONTRACT_ERROR =
  'Jellyfin does not expose a verified private playlist creation contract at /api-docs/openapi.json.';
const MIGRATION_CONTRACT_READ_ERROR =
  'Jellyfin’s migration API contract could not be read at /api-docs/openapi.json.';
export const MAX_CATALOG_ITEMS = 200_000;
export const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
export const MAX_MIGRATION_STATE_ITEMS = 100_000;
export const MAX_MIGRATION_STATE_BYTES = 32 * 1024 * 1024;

/** The reusable destination identities no longer describe the current library. */
export class CatalogChangedError extends MediaError {}
const MAX_STATE_BATCH_IDS = 100;
export const MAX_DESTINATION_BATCH_IDS = 170;
const MAX_ENCODED_BATCH_IDS = 6000;
/** Bound per-item access checks; unresolved large catalogs require a fresh saved index. */
export const MAX_DESTINATION_ACCESS_CHECKS = 2048;
const DESTINATION_ACCESS_DEADLINE_MS = 60_000;
const MAX_DESTINATION_LIBRARY_IDS = 1000;
interface DestinationAccessBudget {
  checks: number;
  deadline?: number;
}

const playableTypes = new Set([
  'Movie',
  'Episode',
  'Audio',
  'MusicVideo',
  'Video',
  'Book',
  'AudioBook',
  'Trailer',
]);
const MIGRATION_ITEM_TYPES =
  'Movie,Episode,Series,Season,Audio,MusicAlbum,MusicArtist,MusicVideo,Video,Book,AudioBook,Photo,PhotoAlbum,BoxSet,Trailer';
const favoriteTypes = new Set(MIGRATION_ITEM_TYPES.split(','));
const PLAYLIST_MEDIA_TYPES = new Set(['Audio', 'Video', 'Photo', 'Book']);

function itemIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    !/[,\u0000-\u001f\u007f]/.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}

/** Keep only fields used by matching, merge safety, and review labels. */
export function projectCatalogItem(value: unknown): MediaItem {
  if (!isObject(value) || !itemIdentifier(value.Id))
    throw new MediaError('The media server returned invalid catalog identifiers.');
  const item: MediaItem = { Id: value.Id };
  for (const [field, maximum] of [
    ['Name', 8192],
    ['Type', 64],
    ['Path', 16_384],
    ['SeriesId', 128],
  ] as const) {
    const entry = value[field];
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== 'string' || entry.length > maximum || /[\u0000-\u001f\u007f]/.test(entry))
      throw new MediaError('The media server returned invalid catalog metadata.');
    item[field] = entry;
  }
  if (typeof item.Type !== 'string' || !item.Type)
    throw new MediaError('The media server returned catalog items without media types.');
  // Optional review labels must not invalidate otherwise usable media identity.
  if (
    typeof value.SeriesName === 'string' &&
    value.SeriesName.length <= 2048 &&
    !/[\u0000-\u001f\u007f]/.test(value.SeriesName)
  )
    item.SeriesName = value.SeriesName;
  if (
    typeof value.ProductionYear === 'number' &&
    Number.isSafeInteger(value.ProductionYear) &&
    value.ProductionYear > 0 &&
    value.ProductionYear <= 9999
  )
    item.ProductionYear = value.ProductionYear;
  for (const field of [
    'IndexNumber',
    'ParentIndexNumber',
    'IndexNumberEnd',
    'RunTimeTicks',
  ] as const) {
    const entry = value[field];
    if (entry === undefined || entry === null) continue;
    // Matching historically accepts integer strings from API-compatible servers.
    if (!(
      (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0) ||
      (typeof entry === 'string' && /^\d{1,16}$/.test(entry) && Number.isSafeInteger(Number(entry)))
    ))
      throw new MediaError('The media server returned invalid catalog numbering.');
    item[field] = entry;
  }
  for (const field of ['ProviderIds', 'SeriesProviderIds'] as const) {
    const entry = value[field];
    if (entry === undefined || entry === null) continue;
    if (!isObject(entry) || Object.keys(entry).length > 64)
      throw new MediaError('The media server returned invalid provider identifiers.');
    const providers: JsonObject = {};
    for (const [key, id] of Object.entries(entry)) {
      if (
        !key ||
        key.length > 128 ||
        /[\u0000-\u001f\u007f]/.test(key) ||
        !(
          (typeof id === 'string' && id.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(id)) ||
          (typeof id === 'number' && Number.isSafeInteger(id))
        )
      )
        throw new MediaError('The media server returned invalid provider identifiers.');
      Object.defineProperty(providers, key, { value: id, enumerable: true, writable: true });
    }
    item[field] = providers;
  }
  return item;
}

function personalState(item: MediaItem): boolean {
  const data = item.UserData ?? {};
  return (
    data.IsFavorite === true ||
    typeof data.Likes === 'boolean' ||
    (typeof data.Rating === 'number' && data.Rating >= 0 && data.Rating <= 10) ||
    (playableTypes.has(item.Type ?? '') &&
      (data.Played === true ||
        Number(data.PlaybackPositionTicks ?? 0) > 0 ||
        Number(data.PlayCount ?? 0) > 0 ||
        (typeof data.LastPlayedDate === 'string' && Date.parse(data.LastPlayedDate) >= 0)))
  );
}

function contractObject(value: unknown, ...path: string[]): JsonObject | undefined {
  for (const key of path) {
    if (!isObject(value) || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return isObject(value) ? value : undefined;
}

function referencesContractSchema(value: JsonObject | undefined, name: string): boolean {
  if (!value) return false;
  // The generated contract uses a direct reference or decorates it with a description.
  const reference = Array.isArray(value.allOf) && value.allOf.length === 1 ? value.allOf[0] : value;
  return (
    isObject(reference) &&
    Object.keys(reference).every((key) => key === '$ref' || key === 'description') &&
    reference.$ref === `#/components/schemas/${name}` &&
    (reference === value ||
      Object.keys(value).every((key) => key === 'allOf' || key === 'description'))
  );
}

const itemUserParameters = [
  { name: 'itemId', in: 'path', type: 'string', format: 'uuid' },
  { name: 'userId', in: 'query', type: 'string', format: 'uuid' },
] as const;

function declaresContractParameters(
  operation: JsonObject,
  expected: ReadonlyArray<{ name: string; in: string; type: string; format?: string }>,
): boolean {
  const parameters = operation.parameters;
  if (!Array.isArray(parameters) || !parameters.every(isObject)) return false;
  return (
    expected.every((definition) => {
      const matches = parameters.filter(
        (parameter) => parameter.name === definition.name && parameter.in === definition.in,
      );
      if (matches.length !== 1) return false;
      const parameter = matches[0]!;
      const schema = contractObject(parameter, 'schema');
      return (
        parameter.deprecated !== true &&
        (definition.in !== 'path' || parameter.required === true) &&
        schema?.type === definition.type &&
        (!definition.format || schema.format === definition.format)
      );
    }) &&
    parameters.every(
      (parameter) =>
        parameter.required !== true ||
        expected.some(
          (definition) => parameter.name === definition.name && parameter.in === definition.in,
        ),
    )
  );
}

function nullableContractField(value: unknown, type?: string): boolean {
  if (!isObject(value) || (value.default !== undefined && value.default !== null)) return false;
  if (value.nullable === true)
    return typeof value.type === 'string' && (!type || value.type === type);
  return (
    Array.isArray(value.type) &&
    value.type.length === 2 &&
    value.type.includes('null') &&
    value.type.some(
      (entry) => typeof entry === 'string' && entry !== 'null' && (!type || entry === type),
    )
  );
}

function writableContractType(value: unknown, type: string): boolean {
  return isObject(value) && value.type === type && value.readOnly !== true;
}

function jellyfinWriteCapabilities(document: JsonObject): MigrationCapabilities {
  const paths = contractObject(document, 'paths');
  const schemas = contractObject(document, 'components', 'schemas');
  const itemPath = '/UserItems/{itemId}/UserData';
  const read = contractObject(paths, itemPath, 'get');
  const readFields = contractObject(schemas, 'UserItemDataDto', 'properties');
  const update = contractObject(paths, itemPath, 'post');
  const updateSchema = contractObject(schemas, 'UpdateUserItemDataDto');
  const updateFields = contractObject(updateSchema, 'properties');
  // Jellyfin's distinct update DTO leaves omitted fields null and only assigns supplied fields.
  // A read DTO, replacement operation, or DTO with non-null defaults cannot prove that contract.
  const userData =
    read?.operationId === 'GetItemUserData' &&
    read.deprecated !== true &&
    declaresContractParameters(read, itemUserParameters) &&
    referencesContractSchema(
      contractObject(read, 'responses', '200', 'content', 'application/json', 'schema'),
      'UserItemDataDto',
    ) &&
    contractObject(readFields, 'Played')?.type === 'boolean' &&
    contractObject(readFields, 'IsFavorite')?.type === 'boolean' &&
    update?.operationId === 'UpdateItemUserData' &&
    update.deprecated !== true &&
    declaresContractParameters(update, itemUserParameters) &&
    referencesContractSchema(
      contractObject(update, 'requestBody', 'content', 'application/json', 'schema'),
      'UpdateUserItemDataDto',
    ) &&
    updateSchema?.type === 'object' &&
    (updateSchema.required === undefined ||
      (Array.isArray(updateSchema.required) && updateSchema.required.length === 0)) &&
    !!updateFields &&
    nullableContractField(updateFields.Played, 'boolean') &&
    nullableContractField(updateFields.IsFavorite, 'boolean') &&
    contractObject(updateFields, 'Played')?.readOnly !== true &&
    contractObject(updateFields, 'IsFavorite')?.readOnly !== true &&
    Object.values(updateFields).every((field) => nullableContractField(field));

  const createPlaylist = contractObject(paths, '/Playlists', 'post');
  const playlistSchema = contractObject(schemas, 'CreatePlaylistDto');
  const playlistFields = contractObject(playlistSchema, 'properties');
  const required = playlistSchema?.required;
  const isPublic = contractObject(playlistFields, 'IsPublic');
  const owner = contractObject(playlistFields, 'UserId');
  const privatePlaylists =
    createPlaylist?.operationId === 'CreatePlaylist' &&
    createPlaylist.deprecated !== true &&
    referencesContractSchema(
      contractObject(createPlaylist, 'requestBody', 'content', 'application/json', 'schema'),
      'CreatePlaylistDto',
    ) &&
    playlistSchema?.type === 'object' &&
    (required === undefined ||
      (Array.isArray(required) &&
        required.every((key) => ['Name', 'Ids', 'Users', 'UserId', 'IsPublic'].includes(key)))) &&
    writableContractType(isPublic, 'boolean') &&
    (!Array.isArray(isPublic?.enum) || isPublic.enum.includes(false)) &&
    writableContractType(playlistFields?.Name, 'string') &&
    writableContractType(owner, 'string') &&
    owner?.format === 'uuid' &&
    writableContractType(playlistFields?.Ids, 'array') &&
    writableContractType(playlistFields?.Users, 'array');
  const append = contractObject(paths, '/Playlists/{playlistId}/Items', 'post');
  const appendPlaylistItems =
    privatePlaylists &&
    append?.operationId === 'AddItemToPlaylist' &&
    append.deprecated !== true &&
    declaresContractParameters(append, [
      { name: 'playlistId', in: 'path', type: 'string', format: 'uuid' },
      { name: 'ids', in: 'query', type: 'array' },
      { name: 'userId', in: 'query', type: 'string', format: 'uuid' },
    ]);

  // The request schema accepts a list, but does not promise to retain duplicate occurrences.
  return { userData, privatePlaylists, appendPlaylistItems };
}

/** RFC Retry-After values only; retain a bounded duration, never the raw header. */
function retryAfterMilliseconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (!text || text.length > 128) return undefined;
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isFinite(seconds) ? Math.min(86_400_000, seconds * 1000) : undefined;
  }
  // IMF-fixdate plus the two obsolete HTTP-date forms recipients may receive.
  const day = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
  const month = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
  const time = '\\d{2}:\\d{2}:\\d{2}';
  const imf = new RegExp(`^${day}, \\d{2} ${month} \\d{4} ${time} GMT$`);
  const obsolete = new RegExp(
    `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \\d{2}-${month}-\\d{2} ${time} GMT$`,
  );
  const asctime = new RegExp(`^${day} ${month} {1,2}\\d{1,2} ${time} \\d{4}$`);
  if (!imf.test(text) && !obsolete.test(text) && !asctime.test(text)) return undefined;
  // HTTP asctime is UTC too, even though its spelling has no explicit timezone.
  const timestamp = Date.parse(asctime.test(text) ? `${text} GMT` : text);
  return Number.isFinite(timestamp)
    ? Math.min(86_400_000, Math.max(0, timestamp - Date.now()))
    : undefined;
}

function dateValue(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value)))
    throw new MediaError('A valid playback date is required.');
  const normalized = new Date(value).toISOString();
  if (!/^\d{4}-/.test(normalized) || normalized.startsWith('0000-'))
    throw new MediaError('A valid playback date is required.');
  return normalized;
}

function writableUserData(value: unknown, requireFields = false): MediaUserDataPatch {
  if (!isObject(value)) throw new MediaError('A valid user-data object is required.');
  const body: MediaUserDataPatch = {};
  for (const field of ['Played', 'IsFavorite', 'Likes'] as const) {
    const candidate = value[field];
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== 'boolean') throw new MediaError('Invalid user-data boolean value.');
    body[field] = candidate;
  }
  for (const field of ['PlaybackPositionTicks', 'PlayCount'] as const) {
    const candidate = value[field];
    if (candidate === undefined || candidate === null) continue;
    if (
      typeof candidate !== 'number' ||
      !Number.isSafeInteger(candidate) ||
      candidate < 0 ||
      (field === 'PlayCount' && candidate > 2_147_483_647)
    )
      throw new MediaError('Invalid user-data playback value.');
    body[field] = candidate;
  }
  if (value.LastPlayedDate !== undefined && value.LastPlayedDate !== null)
    body.LastPlayedDate = dateValue(value.LastPlayedDate);
  if (value.Rating !== undefined && value.Rating !== null) {
    if (
      typeof value.Rating !== 'number' ||
      !Number.isFinite(value.Rating) ||
      value.Rating < 0 ||
      value.Rating > 10
    )
      throw new MediaError('Invalid user-data rating value.');
    body.Rating = value.Rating;
  }
  if (requireFields && !Object.keys(body).length)
    throw new MediaError('A writable user-data field is required.');
  return body;
}

/** Retain matching fields and writable activity, rather than a destination's complete item DTO. */
function projectMigrationItem(value: unknown): MediaItem {
  if (!isObject(value)) return projectCatalogItem(value);
  const name = value.Name;
  const invalidName =
    name !== undefined &&
    name !== null &&
    (typeof name !== 'string' || name.length > 2048 || /[\u0000-\u001f\u007f]/.test(name));
  // A label cannot change matching identity or activity. Keep every identity field strict.
  const projected = projectCatalogItem(invalidName ? { ...value, Name: undefined } : value);
  if (value.UserData !== undefined && value.UserData !== null)
    projected.UserData = writableUserData(value.UserData);
  return projected;
}

/** Accept small raster avatars only; PNG/JPEG dimensions also bound decompression work. */
function validateImage(image: MediaUserImage): MediaUserImage {
  const invalid = () => new MediaError('The profile image is not a supported small PNG or JPEG.');
  if (!image || !(image.data instanceof Uint8Array) || image.data.length > MAX_IMAGE_BYTES)
    throw invalid();
  const data = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  let width = 0;
  let height = 0;
  if (image.contentType === 'image/png') {
    if (
      data.length < 24 ||
      !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      data.readUInt32BE(8) !== 13 ||
      data.toString('ascii', 12, 16) !== 'IHDR'
    )
      throw invalid();
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
  } else if (image.contentType === 'image/jpeg') {
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw invalid();
    let offset = 2;
    while (offset < data.length) {
      if (data[offset++] !== 0xff) throw invalid();
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > data.length) throw invalid();
      const length = data.readUInt16BE(offset);
      if (length < 2 || offset + length > data.length) throw invalid();
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        )
      ) {
        if (length < 8) throw invalid();
        height = data.readUInt16BE(offset + 3);
        width = data.readUInt16BE(offset + 5);
        break;
      }
      offset += length;
    }
  } else throw invalid();
  if (!width || !height || width > 256 || height > 256) throw invalid();
  return image;
}

/** Bounds custom transports and streams even when they ignore the fetch signal. */
export async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function cancelBody(response: Response | undefined): void {
  // Cancellation must not be awaited: a malicious or custom stream may never settle it.
  if (response?.body) void response.body.cancel().catch(() => {});
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Conservative API-key client. Mutations are never retried after uncertain outcomes. */
export class MediaClient implements MediaAPI {
  pageSize = 500;
  readonly kind: MediaKind;
  private readonly label: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly transport: FetchTransport;
  private readonly backupTransport: FetchTransport;
  private readonly sleep: (milliseconds: number) => Promise<unknown>;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly catalogIdleMs: number;
  private readonly catalogDeadlineMs: number;
  private readonly workload?: MediaWorkload;
  private readonly observeRead?: (event: DestinationReadEvent) => void;
  private readonly controller = new AbortController();
  private capabilities?: Promise<MigrationCapabilities>;

  constructor(
    url: string,
    apiKey: string,
    kind: MediaKind = 'jellyfin',
    options: MediaClientOptions = {},
  ) {
    if (kind !== 'emby' && kind !== 'jellyfin')
      throw new MediaError('Unsupported media server type.');
    let parsed: URL;
    try {
      parsed = new URL(url.trim());
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        !parsed.hostname ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        url.includes('?') ||
        url.includes('#')
      )
        throw new Error();
    } catch {
      throw new MediaError(
        'Server URL must be an HTTP(S) address without credentials or query parameters.',
      );
    }
    if (typeof apiKey !== 'string' || !apiKey.trim() || /[\r\n]/.test(apiKey))
      throw new MediaError('A valid media server API key is required.');
    this.kind = kind;
    this.label = kind === 'jellyfin' ? 'Jellyfin' : 'Emby';
    this.baseUrl = parsed.toString().replace(/\/+$/, '') + '/';
    this.apiKey = apiKey;
    this.transport = options.transport ?? fetch;
    this.backupTransport = options.transport ?? patientTransport;
    this.sleep = options.sleep ?? delay;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.catalogIdleMs = options.catalogIdleMs ?? 100;
    this.catalogDeadlineMs = options.catalogDeadlineMs ?? 15 * 60_000;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.workload = options.workload;
    this.observeRead = options.observeRead;
    if (
      !Number.isFinite(this.timeoutMs) ||
      this.timeoutMs <= 0 ||
      this.timeoutMs > 60_000 ||
      !Number.isSafeInteger(this.catalogIdleMs) ||
      this.catalogIdleMs < 0 ||
      this.catalogIdleMs > 60_000 ||
      !Number.isSafeInteger(this.catalogDeadlineMs) ||
      this.catalogDeadlineMs <= 0 ||
      this.catalogDeadlineMs > 30 * 60_000 ||
      !Number.isSafeInteger(this.maxResponseBytes) ||
      this.maxResponseBytes <= 0 ||
      this.maxResponseBytes > MAX_RESPONSE_BYTES
    )
      throw new MediaError('Invalid media server client configuration.');
  }

  async close(): Promise<void> {
    this.controller.abort();
  }

  private id(value: string): string {
    if (typeof value !== 'string' || !value || value === '.' || value === '..')
      throw new MediaError('A valid media server identifier is required.');
    return encodeURIComponent(value);
  }

  private async request(
    method: string,
    path: string,
    params?: Record<string, string | number>,
    body?: unknown,
    decode: boolean | 'image' | 'allowedMethods' = true,
    bodyContentType?: MediaUserImage['contentType'],
    options: {
      signal?: AbortSignal;
      retry?: boolean;
      timeoutMs?: number;
      maxBytes?: number;
      onAttempt?: () => void;
      /** Only for the request that asks Jellyfin for a backup. */
      forBackup?: boolean;
    } = {},
  ): Promise<unknown> {
    const attempts = method === 'GET' && options.retry !== false ? 3 : 1;
    const timeoutMs = options.forBackup
      ? JELLYFIN_BACKUP_ANSWER_MS
      : Math.min(this.timeoutMs, options.timeoutMs ?? this.timeoutMs);
    const transport = options.forBackup ? this.backupTransport : this.transport;
    const url = new URL(this.baseUrl + path.replace(/^\/+/, ''));
    for (const [key, value] of Object.entries(params ?? {}))
      url.searchParams.set(key, String(value));
    for (let attempt = 0; attempt < attempts; attempt++) {
      const timeout = new AbortController();
      const deadline = Date.now() + timeoutMs;
      const timer = setTimeout(() => timeout.abort(), timeoutMs);
      timer.unref();
      const signal = AbortSignal.any([
        this.controller.signal,
        timeout.signal,
        ...(options.signal ? [options.signal] : []),
      ]);
      let response: Response | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        if (signal.aborted) throw signal.reason;
        options.onAttempt?.();
        const pending = transport(url.toString(), {
          method,
          redirect: 'manual',
          headers: {
            ...(this.kind === 'jellyfin'
              ? {
                  Authorization: `MediaBrowser Client="Jellyport", Device="Jellyport", DeviceId="jellyport-service", Version="0.3.0", Token="${this.apiKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
                }
              : { 'X-Emby-Token': this.apiKey }),
            Accept: decode === 'image' ? 'image/png, image/jpeg' : 'application/json',
            'User-Agent': 'Jellyport/0.3',
            ...(body !== undefined
              ? { 'Content-Type': bodyContentType ?? 'application/json' }
              : {}),
          },
          ...(body !== undefined
            ? { body: bodyContentType ? String(body) : JSON.stringify(body) }
            : {}),
          signal,
        });
        // A transport that resolves after the deadline must not leave an unread body open.
        void pending.then(
          (late) => {
            if (signal.aborted) cancelBody(late);
          },
          () => {},
        );
        response = await abortable(pending, signal);
        if ([429, 503].includes(response.status) && attempt + 1 < attempts) {
          const parsed = Number(response.headers.get('Retry-After') ?? '0.2');
          cancelBody(response);
          response = undefined;
          await abortable(
            this.sleep(Number.isFinite(parsed) ? Math.min(2, Math.max(0, parsed)) * 1000 : 200),
            signal,
          );
          continue;
        }
        if (decode === 'image' && response.status === 404) return null;
        if (decode === 'allowedMethods' && response.status === 405)
          return response.headers.get('Allow');
        if (!response.ok)
          throw new MediaError(
            `${this.label} rejected the request (HTTP ${response.status}).`,
            response.status,
            retryAfterMilliseconds(response.headers.get('Retry-After')),
          );
        if (!decode || decode === 'allowedMethods' || response.status === 204) return null;
        const maxBytes =
          decode === 'image'
            ? Math.min(this.maxResponseBytes, MAX_IMAGE_BYTES)
            : Math.min(this.maxResponseBytes, options.maxBytes ?? this.maxResponseBytes);
        const declaredLength = Number(response.headers.get('Content-Length'));
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes)
          throw new MediaError(`${this.label} API response exceeds the supported size.`);
        if (!response.body) throw new MediaError(`${this.label} returned an invalid API response.`);
        reader = response.body.getReader();
        let buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes));
        let bytes = 0;
        while (true) {
          // Immediate stream chunks must not starve the deadline's timer callback.
          if (Date.now() >= deadline) {
            timeout.abort();
            throw signal.reason;
          }
          const chunk = await abortable(reader.read(), signal);
          if (chunk.done) break;
          const nextSize = bytes + chunk.value.byteLength;
          if (nextSize > maxBytes)
            throw new MediaError(`${this.label} API response exceeds the supported size.`);
          if (nextSize > buffer.length) {
            const expanded = Buffer.allocUnsafe(
              Math.min(maxBytes, Math.max(nextSize, buffer.length * 2)),
            );
            buffer.copy(expanded, 0, 0, bytes);
            buffer = expanded;
          }
          buffer.set(chunk.value, bytes);
          bytes = nextSize;
        }
        if (decode === 'image') {
          if (Date.now() >= deadline) {
            timeout.abort();
            throw signal.reason;
          }
          const contentType = response.headers
            .get('Content-Type')
            ?.split(';')[0]
            ?.trim()
            .toLowerCase();
          if (contentType !== 'image/png' && contentType !== 'image/jpeg')
            throw new MediaError('The profile image is not a supported small PNG or JPEG.');
          const image = validateImage({
            contentType,
            data: new Uint8Array(buffer.subarray(0, bytes)),
          });
          if (Date.now() >= deadline) {
            timeout.abort();
            throw signal.reason;
          }
          return image;
        }
        let result: unknown;
        try {
          result = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
        } catch {
          throw new MediaError(`${this.label} returned an invalid API response.`);
        }
        if (Date.now() >= deadline) {
          timeout.abort();
          throw signal.reason;
        }
        return result;
      } catch (error) {
        if (error instanceof MediaError) throw error;
        const timedOut =
          signal.aborted ||
          (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name));
        const suffix =
          method !== 'GET' && method !== 'OPTIONS'
            ? ' The operation may have been applied; check before retrying.'
            : '';
        throw new MediaError(
          (timedOut ? `${this.label} request timed out.` : `Unable to connect to ${this.label}.`) +
            suffix,
        );
      } finally {
        clearTimeout(timer);
        if (reader) {
          void reader.cancel().catch(() => {});
          try {
            reader.releaseLock();
          } catch {
            /* The canceled read may still be settling. */
          }
        } else cancelBody(response);
      }
    }
    throw new MediaError(`${this.label} request failed.`);
  }

  private object(value: unknown): JsonObject {
    if (!isObject(value)) throw new MediaError(`${this.label} returned an invalid API response.`);
    return value;
  }

  private validUser(value: unknown): MediaUser {
    if (
      !isObject(value) ||
      typeof value.Id !== 'string' ||
      !value.Id ||
      typeof value.Name !== 'string' ||
      !value.Name
    )
      throw new MediaError(`${this.label} returned an invalid user list.`);
    return value as MediaUser;
  }

  async systemInfo(options?: { signal?: AbortSignal; retry?: boolean }): Promise<JsonObject> {
    return this.object(
      await this.request('GET', 'System/Info', undefined, undefined, true, undefined, options),
    );
  }
  async libraryFolders(signal: AbortSignal) {
    return this.request('GET', 'Library/VirtualFolders', undefined, undefined, true, undefined, {
      signal,
      retry: false,
      maxBytes: 1024 * 1024,
    });
  }
  async jellyfinBackups(scope?: 'catalog-import'): Promise<JellyfinBackupManifest[]> {
    if (this.kind !== 'jellyfin')
      throw new MediaError('Native backup automation requires Jellyfin.');
    return parseJellyfinBackups(
      await this.request('GET', 'Backup', undefined, undefined, true, undefined, {
        retry: false,
      }),
      scope,
    );
  }
  async createJellyfinBackup(): Promise<JellyfinBackupManifest> {
    if (this.kind !== 'jellyfin')
      throw new MediaError('Native backup automation requires Jellyfin.');
    const manifest = parseJellyfinBackupManifest(
      await this.request(
        'POST',
        'Backup/Create',
        undefined,
        { Database: true, Metadata: false, Trickplay: false, Subtitles: false },
        true,
        undefined,
        { forBackup: true },
      ),
    );
    if (manifest.metadata || manifest.trickplay || manifest.subtitles)
      throw new MediaError('Jellyfin did not confirm a database-only backup.');
    return manifest;
  }
  async jellyfinBackupTasks(): Promise<JellyfinBackupTask[]> {
    if (this.kind !== 'jellyfin')
      throw new MediaError('Native backup automation requires Jellyfin.');
    return parseJellyfinBackupTasks(
      await this.request('GET', 'ScheduledTasks', undefined, undefined, true, undefined, {
        retry: false,
      }),
    );
  }
  async users(): Promise<MediaUser[]> {
    const value = await this.request('GET', 'Users');
    if (!Array.isArray(value)) throw new MediaError(`${this.label} returned an invalid user list.`);
    return value.map((item) => this.validUser(item));
  }
  async user(id: string): Promise<MediaUser> {
    return this.validUser(await this.request('GET', `Users/${this.id(id)}`));
  }

  private async yieldRead(signal = this.controller.signal): Promise<void> {
    try {
      await delay(0, undefined, { signal });
    } catch {
      throw new MediaError(`${this.label} migration read was canceled.`);
    }
  }

  private async readPage(
    operation: MediaReadOperation,
    path: string,
    params: Record<string, string | number>,
    signal = this.controller.signal,
  ): Promise<JsonObject> {
    const read = async (signal: AbortSignal, onAttempt?: () => void) =>
      this.object(
        await this.request('GET', path, params, undefined, true, undefined, {
          signal,
          retry: false,
          timeoutMs: this.kind === 'jellyfin' ? this.timeoutMs : (this.workload?.maxReadMs ?? 5000),
          onAttempt,
        }),
      );
    if (this.kind === 'emby' && this.workload)
      return this.workload.read(operation, read, {
        signal,
        items: (data) => (Array.isArray(data.Items) ? data.Items.length : 0),
      });
    // Yield even with a synthetic immediate transport, so close() can interrupt long reads.
    await this.yieldRead(signal);
    return this.kind === 'jellyfin'
      ? this.destinationRead(
          operation === 'catalog' ? 'catalog' : 'user_state',
          (onAttempt) => read(signal, onAttempt),
          signal,
        )
      : read(signal);
  }

  private async destinationRead(
    operation: DestinationReadEvent['operation'],
    read: (onAttempt: () => void) => Promise<JsonObject>,
    signal = this.controller.signal,
  ): Promise<JsonObject> {
    const started = performance.now();
    let items = 0;
    let attempts = 0;
    let outcome: DestinationReadEvent['outcome'] = 'failed';
    try {
      const data = await read(() => attempts++);
      items = Array.isArray(data.Items) ? data.Items.length : 0;
      outcome = 'completed';
      return data;
    } finally {
      if (signal.aborted) outcome = 'canceled';
      try {
        this.observeRead?.({
          event: 'destination_read',
          operation,
          outcome,
          duration_ms: Math.max(0, performance.now() - started),
          items,
          attempts,
        });
      } catch {
        // Diagnostic callbacks cannot change migration behavior or leak request data.
      }
    }
  }

  private async itemsByType(
    userId: string | undefined,
    itemTypes: string,
    expanded = false,
    watchedOnly = false,
    catalogOnly = false,
    migrationProjection = false,
    catalogRead?: CatalogReadContext,
  ): Promise<MediaItem[]> {
    const path = userId !== undefined ? `Users/${this.id(userId)}/Items` : 'Items';
    const items: MediaItem[] = [];
    const seenIds = new Set<string>();
    let start = 0;
    let total: number | undefined;
    let retainedBytes = 0;
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1)
      throw new MediaError('Invalid media pagination size.');
    const destinationCatalog = catalogOnly && this.kind === 'jellyfin';
    const pageSize = Math.min(
      this.kind === 'emby' || destinationCatalog ? 100 : 500,
      this.pageSize,
    );
    while (true) {
      catalogRead?.check();
      if (destinationCatalog && start > 0 && this.catalogIdleMs > 0)
        await delay(this.catalogIdleMs, undefined, {
          signal: catalogRead?.signal ?? this.controller.signal,
        });
      catalogRead?.check();
      if (migrationProjection) await this.yieldRead();
      const params = {
        IncludeItemTypes: itemTypes,
        Recursive: 'true',
        Fields:
          expanded && this.kind === 'emby'
            ? 'ProviderIds,Path,UserDataPlayCount,UserDataLastPlayedDate'
            : 'ProviderIds,Path',
        EnableUserData: userId !== undefined ? 'true' : 'false',
        EnableImages: 'false',
        SortBy: 'SortName',
        SortOrder: 'Ascending',
        StartIndex: start,
        Limit: pageSize,
        EnableTotalRecordCount: !catalogOnly && start === 0 ? 'true' : 'false',
        ...(watchedOnly ? { IsPlayed: 'true' } : {}),
        // Neutral Movie/Series queries otherwise trigger Jellyfin's whole-tree
        // collection post-filtering before Limit/StartIndex are applied.
        ...(destinationCatalog ? { CollapseBoxSetItems: 'false' } : {}),
      };
      const operation = itemTypes === 'Playlist' ? 'playlists' : userId ? 'user_state' : 'catalog';
      const pageStarted = performance.now();
      const data =
        this.kind === 'emby' || catalogOnly
          ? await this.readPage(operation, path, params, catalogRead?.signal)
          : this.object(await this.request('GET', path, params));
      if (!Array.isArray(data.Items) || data.Items.some((item) => !isObject(item)))
        throw new MediaError(`${this.label} returned an invalid library page.`);
      catalogRead?.check();
      if (!data.Items.length) {
        catalogRead?.page(items.length, performance.now() - pageStarted);
        break;
      }
      if (data.Items.some((item) => typeof item.Id !== 'string' || !item.Id))
        throw new MediaError(`${this.label} returned library items without identifiers.`);
      if (data.Items.length > pageSize)
        throw new MediaError(`${this.label} returned an oversized library page.`);
      const page = catalogOnly
        ? data.Items.map(projectCatalogItem)
        : migrationProjection
          ? data.Items.map(projectMigrationItem)
          : (data.Items as MediaItem[]);
      // With counting disabled, some servers report only this page's size (or zero).
      // Keep the first requested total instead of treating those later values as an end.
      if (
        !catalogOnly &&
        start === 0 &&
        typeof data.TotalRecordCount === 'number' &&
        Number.isSafeInteger(data.TotalRecordCount) &&
        data.TotalRecordCount >= page.length
      )
        total = data.TotalRecordCount;
      if (page.every((item) => seenIds.has(item.Id)))
        throw new MediaError(
          `${this.label} repeated a library page; refresh the library and retry.`,
        );
      for (const item of page) {
        if (catalogOnly && seenIds.has(item.Id))
          throw new MediaError(
            `${this.label} repeated catalog identifiers; refresh the catalog before retrying.`,
          );
        if (!seenIds.has(item.Id)) {
          retainedBytes += Buffer.byteLength(JSON.stringify(item));
          if (items.length >= MAX_CATALOG_ITEMS || retainedBytes > MAX_CATALOG_BYTES)
            throw new MediaError(`${this.label} catalog exceeds the supported migration size.`);
          items.push(item);
        }
        seenIds.add(item.Id);
      }
      catalogRead?.check();
      catalogRead?.page(items.length, performance.now() - pageStarted);
      start += page.length;
      if (start > MAX_CATALOG_ITEMS)
        throw new MediaError(`${this.label} library exceeds the supported migration size.`);
      if (total !== undefined && start >= total) break;
      // Without a valid first total, continue to an empty page. A server may return
      // fewer than Limit before the end, so a short page alone is not sufficient.
    }
    return items;
  }

  async items(userId?: string): Promise<MediaItem[]> {
    const items = await this.itemsByType(userId, 'Movie,Episode');
    const needsSeries = new Set(
      items
        .filter((item) => item.Type === 'Episode' && item.SeriesId && !item.SeriesProviderIds)
        .map((item) => item.SeriesId),
    );
    if (needsSeries.size) {
      const series = await this.itemsByType(userId, 'Series');
      const providers = new Map(
        series
          .filter((item) => needsSeries.has(item.Id) && isObject(item.ProviderIds))
          .map((item) => [item.Id, item.ProviderIds!]),
      );
      for (const item of items) {
        const values = item.SeriesId ? providers.get(item.SeriesId) : undefined;
        if (values && !item.SeriesProviderIds) item.SeriesProviderIds = structuredClone(values);
      }
    }
    return items;
  }

  /**
   * One reusable, user-neutral catalog. SortName is the documented common order;
   * the API has no verified ID tie-break/cursor. Retain it only here, never on state reads.
   * Concurrent library edits can still shift OFFSET pages; repeated IDs fail closed.
   */
  async catalogItems(options: CatalogReadOptions = {}): Promise<MediaItem[]> {
    const started = performance.now();
    const budget = new AbortController();
    const bounded = this.kind === 'jellyfin';
    const signal = AbortSignal.any([
      this.controller.signal,
      budget.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    const deadlineError = () => new MediaError('Jellyfin catalog preparation timed out.');
    const check = () => {
      if (
        bounded &&
        performance.now() - started >= this.catalogDeadlineMs &&
        !budget.signal.aborted
      )
        budget.abort(deadlineError());
      if (budget.signal.aborted) throw deadlineError();
      if (signal.aborted) throw new MediaError(`${this.label} catalog preparation was canceled.`);
    };
    const timer = bounded
      ? setTimeout(() => budget.abort(deadlineError()), this.catalogDeadlineMs)
      : undefined;
    timer?.unref();
    let pages = 0;
    const context: CatalogReadContext = {
      signal,
      check,
      page: (items, durationMs) => {
        check();
        pages++;
        try {
          options.onProgress?.({
            pages,
            items,
            elapsed_ms: Math.max(0, performance.now() - started),
            last_page_ms: Math.max(0, durationMs),
          });
        } catch {
          // Diagnostic observers cannot alter catalog contents or migration behavior.
        }
        check();
      },
    };
    try {
      check();
      const items = await this.itemsByType(
        undefined,
        MIGRATION_ITEM_TYPES,
        false,
        false,
        true,
        false,
        context,
      );
      // Account for existing projected fields before adding any derived identities.
      let bytes = 0;
      const providers = new Map<string, JsonObject>();
      for (let index = 0; index < items.length; index++) {
        if (index % 1000 === 0) await this.yieldRead(signal);
        check();
        const item = items[index]!;
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (bytes > MAX_CATALOG_BYTES)
          throw new MediaError(`${this.label} catalog exceeds the supported migration size.`);
        if (item.Type === 'Series' && isObject(item.ProviderIds))
          providers.set(item.Id, item.ProviderIds);
      }
      for (let index = 0; index < items.length; index++) {
        if (index % 1000 === 0) await this.yieldRead(signal);
        check();
        const item = items[index]!;
        const values = item.SeriesId ? providers.get(item.SeriesId) : undefined;
        if (!values || item.SeriesProviderIds) continue;
        const nextBytes =
          bytes +
          Buffer.byteLength(JSON.stringify({ ...item, SeriesProviderIds: values })) -
          Buffer.byteLength(JSON.stringify(item));
        if (nextBytes > MAX_CATALOG_BYTES)
          throw new MediaError(`${this.label} catalog exceeds the supported migration size.`);
        item.SeriesProviderIds = values;
        bytes = nextBytes;
      }
      check();
      return items;
    } catch (error) {
      check();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async migrationState(
    userId: string,
    catalog: MediaItem[],
    scope: 'complete' | 'watched_only' | 'played_favorites' = 'complete',
  ): Promise<MediaItem[]> {
    if (this.kind !== 'emby')
      throw new MediaError('Explicit migration-state reads are verified only for Emby sources.');
    this.id(userId);
    if (
      !Array.isArray(catalog) ||
      catalog.length > MAX_CATALOG_ITEMS ||
      !['complete', 'watched_only', 'played_favorites'].includes(scope)
    )
      throw new MediaError('Invalid migration state catalog.');
    const seenCatalog = new Set<string>();
    let catalogBytes = 0;
    for (let index = 0; index < catalog.length; index++) {
      if (index % 1000 === 0) await this.yieldRead();
      const item = catalog[index]!;
      const projected = projectCatalogItem(item);
      if (seenCatalog.has(projected.Id))
        throw new MediaError('The migration catalog contains duplicate identifiers.');
      seenCatalog.add(projected.Id);
      catalogBytes += Buffer.byteLength(JSON.stringify(projected));
      if (catalogBytes > MAX_CATALOG_BYTES)
        throw new MediaError('The migration catalog exceeds the supported size.');
    }
    const items: MediaItem[] = [];
    let retainedBytes = 0;
    for (let offset = 0; offset < catalog.length;) {
      const batch: MediaItem[] = [];
      while (offset < catalog.length && batch.length < MAX_STATE_BATCH_IDS) {
        const candidate = catalog[offset]!;
        const ids = [...batch.map((item) => item.Id), candidate.Id].join(',');
        if (encodeURIComponent(ids).length > MAX_ENCODED_BATCH_IDS && batch.length) break;
        batch.push(candidate);
        offset++;
      }
      const allowed = new Map(batch.map((item) => [item.Id, item]));
      const seen = new Set<string>();
      let start = 0;
      while (seen.size < allowed.size) {
        const data = await this.readPage('user_state', `Users/${this.id(userId)}/Items`, {
          Ids: batch.map((item) => item.Id).join(','),
          EnableUserData: 'true',
          EnableImages: 'false',
          EnableTotalRecordCount: 'false',
          ...(scope !== 'played_favorites'
            ? { Fields: 'UserDataPlayCount,UserDataLastPlayedDate' }
            : {}),
          StartIndex: start,
          Limit: batch.length,
        });
        if (!Array.isArray(data.Items) || data.Items.length > batch.length)
          throw new MediaError(`${this.label} returned an invalid user-state page.`);
        if (!data.Items.length) break; // Deleted/inaccessible catalog IDs are omitted by the API.
        for (const value of data.Items) {
          if (
            !isObject(value) ||
            !itemIdentifier(value.Id) ||
            !allowed.has(value.Id) ||
            seen.has(value.Id)
          )
            throw new MediaError(
              `${this.label} returned unexpected or repeated user-state identifiers.`,
            );
          const metadata = allowed.get(value.Id)!;
          if (value.Type !== undefined && value.Type !== metadata.Type)
            throw new MediaError(
              `${this.label} changed a catalog item type during the migration read.`,
            );
          if (!isObject(value.UserData))
            throw new MediaError(`${this.label} returned user state without a valid data object.`);
          const state = writableUserData(value.UserData, true);
          const item = { ...metadata, UserData: state };
          seen.add(value.Id);
          if (
            scope === 'watched_only'
              ? !playableTypes.has(item.Type ?? '') || state.Played !== true
              : scope === 'played_favorites'
                ? !(
                    (playableTypes.has(item.Type ?? '') && state.Played === true) ||
                    (favoriteTypes.has(item.Type ?? '') && state.IsFavorite === true)
                  )
                : !personalState(item)
          )
            continue;
          const projected = {
            ...projectCatalogItem(metadata),
            UserData:
              scope === 'played_favorites'
                ? {
                    ...(typeof state.Played === 'boolean' ? { Played: state.Played } : {}),
                    ...(typeof state.IsFavorite === 'boolean'
                      ? { IsFavorite: state.IsFavorite }
                      : {}),
                  }
                : state,
          };
          retainedBytes += Buffer.byteLength(JSON.stringify(projected));
          if (
            items.length >= MAX_MIGRATION_STATE_ITEMS ||
            retainedBytes > MAX_MIGRATION_STATE_BYTES
          )
            throw new MediaError(
              `${this.label} personal state exceeds the supported migration size.`,
            );
          items.push(projected);
        }
        start += data.Items.length;
      }
    }
    return items;
  }

  /** Apply current folder policy without assuming explicit-ID queries enforce it. */
  private async destinationAccessibleIds(
    userId: string,
    candidates: MediaItem[],
    memberships: Map<string, string[] | undefined>,
    hashes: Set<string>,
    budget: DestinationAccessBudget,
  ): Promise<Set<string>> {
    await this.yieldRead();
    const user = this.validUser(
      await this.destinationRead('user_access', async (onAttempt) =>
        this.object(
          await this.request(
            'GET',
            `Users/${this.id(userId)}`,
            undefined,
            undefined,
            true,
            undefined,
            {
              onAttempt,
            },
          ),
        ),
      ),
    );
    const normalize = (value: string) =>
      /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)
        ? value.replaceAll('-', '').toLowerCase()
        : value;
    if (normalize(user.Id) !== normalize(userId) || !isObject(user.Policy))
      throw new MediaError('Jellyfin returned invalid destination library access policy.');
    const policy = user.Policy;
    if (typeof policy.EnableAllFolders !== 'boolean')
      throw new MediaError('Jellyfin returned invalid destination library access policy.');
    const policyIds = (value: unknown) => {
      if (value === undefined || value === null) return new Set<string>();
      if (
        !Array.isArray(value) ||
        value.length > MAX_DESTINATION_LIBRARY_IDS ||
        value.some((id) => !itemIdentifier(id))
      )
        throw new MediaError('Jellyfin returned invalid destination library access policy.');
      return new Set(value.map((id: string) => normalize(id)));
    };
    const enabled = policyIds(policy.EnabledFolders);
    const blocked = policyIds(policy.BlockedMediaFolders);
    const liveConfiguration = await this.destinationRead('user_access', async (onAttempt) => ({
      Items: await this.request(
        'GET',
        'Library/VirtualFolders',
        undefined,
        undefined,
        true,
        undefined,
        { onAttempt },
      ),
    }));
    if (
      !Array.isArray(liveConfiguration.Items) ||
      liveConfiguration.Items.length > MAX_DESTINATION_LIBRARY_IDS
    )
      throw new MediaError('Jellyfin library configuration could not be validated.');
    const configuration = liveConfiguration.Items.map((folder) => {
      if (!isObject(folder))
        throw new MediaError('Jellyfin library configuration could not be validated.');
      return { id: folder.ItemId, locations: folder.Locations } as JellyfinLibraryConfigEntry;
    });
    const currentHash = jellyfinLibraryConfigHash(configuration);
    if ([...hashes].some((hash) => hash !== currentHash))
      throw new CatalogChangedError(
        'Jellyfin library configuration changed since the matching backup. Import a fresh Jellyfin matching backup before migrating. No item updates were started.',
      );
    const allowed = new Set<string>();
    const exceptions: MediaItem[] = [];
    for (const candidate of candidates) {
      const libraries = memberships.get(candidate.Id);
      // Empty membership is emitted only when the saved index proves that the item
      // has no associated library. A missing field remains unresolved, never empty.
      const permitted =
        libraries !== undefined &&
        (!libraries.length ||
          libraries.some((id) =>
            blocked.size
              ? !blocked.has(normalize(id))
              : policy.EnableAllFolders || enabled.has(normalize(id)),
          ));
      if (permitted) allowed.add(candidate.Id);
      else exceptions.push(candidate);
    }
    const confirmed = await this.destinationProbeAccess(userId, exceptions, budget);
    for (const id of confirmed) allowed.add(id);
    return allowed;
  }

  private async destinationProbeAccess(
    userId: string,
    exceptions: MediaItem[],
    budget: DestinationAccessBudget,
    onAccessible?: (candidate: MediaItem, signal: AbortSignal) => Promise<void>,
  ): Promise<Set<string>> {
    const allowed = new Set<string>();
    if (budget.checks + exceptions.length > MAX_DESTINATION_ACCESS_CHECKS)
      throw new MediaError(
        'Too many destination items need individual access checks. Import a fresh Jellyfin matching backup with library membership metadata before migrating. No item updates were started.',
      );
    budget.checks += exceptions.length;
    if (!exceptions.length) return allowed;
    budget.deadline ??= performance.now() + DESTINATION_ACCESS_DEADLINE_MS;

    // A snapshot's library association can be stale. Confirm predicted denials as
    // well as unknown memberships with the exact same target-scoped item lookup
    // used by the write endpoint. The UserData GET avoids on-demand metadata refresh.
    const phase = new AbortController();
    const signal = AbortSignal.any([this.controller.signal, phase.signal]);
    let failure: unknown;
    let failed = false;
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      failure = error;
      phase.abort();
    };
    const timer = setTimeout(
      () =>
        fail(
          new MediaError(
            'Destination access checks exceeded the 60-second safety limit. Import a fresh Jellyfin matching backup and retry. No item updates were started.',
          ),
        ),
      Math.max(0, budget.deadline - performance.now()),
    );
    timer.unref();
    let next = 0;
    const worker = async () => {
      try {
        while (!failed) {
          const candidate = exceptions[next++];
          if (!candidate) return;
          await this.yieldRead(signal);
          let data: JsonObject;
          try {
            data = await this.destinationRead(
              'user_access',
              async (onAttempt) =>
                this.object(
                  await this.request(
                    'GET',
                    `UserItems/${this.id(candidate.Id)}/UserData`,
                    { userId },
                    undefined,
                    true,
                    undefined,
                    {
                      signal,
                      onAttempt,
                    },
                  ),
                ),
              signal,
            );
          } catch (error) {
            if (signal.aborted) throw error;
            if (!(error instanceof MediaError) || error.statusCode !== 404) throw error;
            // Confirmed unavailable IDs are not sent through the permissive batch API.
            continue;
          }
          const normalize = (value: string) =>
            /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(
              value,
            )
              ? value.replaceAll('-', '').toLowerCase()
              : value;
          if (
            typeof data.Played !== 'boolean' ||
            (data.ItemId !== undefined &&
              (typeof data.ItemId !== 'string' ||
                normalize(data.ItemId) !== normalize(candidate.Id)))
          )
            throw new MediaError('Jellyfin returned invalid destination access-check state.');
          await onAccessible?.(candidate, signal);
          allowed.add(candidate.Id);
        }
      } catch (error) {
        fail(
          this.controller.signal.aborted
            ? new MediaError('Jellyfin migration read was canceled.')
            : error,
        );
      }
    };
    try {
      // Abort active transports and drain every worker before returning on failure.
      await Promise.allSettled(Array.from({ length: Math.min(4, exceptions.length) }, worker));
      if (failed) throw failure;
      if (signal.aborted) throw new MediaError('Jellyfin migration read was canceled.');
      return allowed;
    } finally {
      clearTimeout(timer);
      phase.abort();
    }
  }

  /**
   * Jellyfin accepts explicit IDs without recursive enumeration or a name sort.
   * Supply the entire bounded batch as Limit. Presentation grouping may omit an
   * accessible version, so confirm omissions with bounded exact access checks and
   * singleton identity reads before treating them as unavailable.
   */
  async destinationItems(userId: string, candidates: MediaItem[]): Promise<MediaItem[]> {
    if (this.kind !== 'jellyfin')
      throw new MediaError('Destination candidate reads require a Jellyfin server.');
    this.id(userId);
    if (!Array.isArray(candidates) || candidates.length > MAX_CATALOG_ITEMS)
      throw new MediaError('Invalid destination candidate catalog.');
    const identifiers = new Set<string>();
    const memberships = new Map<string, string[] | undefined>();
    const hashes = new Set<string>();
    let catalogBytes = 0;
    for (let index = 0; index < candidates.length; index++) {
      if (index % 1000 === 0) await this.yieldRead();
      const item = projectCatalogItem(candidates[index]);
      if (identifiers.has(item.Id))
        throw new MediaError('The destination candidate catalog contains duplicate identifiers.');
      identifiers.add(item.Id);
      const libraries = candidates[index]!.JellyportLibraryIds;
      const hash = candidates[index]!.JellyportLibraryConfigHash;
      if (
        libraries !== undefined &&
        (!Array.isArray(libraries) ||
          libraries.length > MAX_DESTINATION_LIBRARY_IDS ||
          libraries.some((id) => typeof id !== 'string' || !/^[a-f0-9]{32}$/i.test(id)) ||
          new Set(libraries.map((id) => id.toLowerCase())).size !== libraries.length)
      )
        throw new MediaError(
          'The destination candidate catalog contains invalid library membership metadata.',
        );
      if (
        hash !== undefined &&
        hash !== null &&
        (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash))
      )
        throw new MediaError(
          'The destination candidate catalog contains invalid library configuration metadata.',
        );
      const boundHash = typeof hash === 'string' ? hash.toLowerCase() : undefined;
      if (libraries !== undefined && boundHash) hashes.add(boundHash);
      memberships.set(item.Id, libraries === undefined || !boundHash ? undefined : [...libraries]);
      catalogBytes +=
        Buffer.byteLength(JSON.stringify(item)) +
        (libraries === undefined ? 0 : Buffer.byteLength(JSON.stringify(libraries))) +
        (boundHash ? boundHash.length : 0);
      if (catalogBytes > MAX_CATALOG_BYTES)
        throw new MediaError('The destination candidate catalog exceeds the supported size.');
    }
    if (!candidates.length) return [];
    const budget: DestinationAccessBudget = { checks: 0 };
    const accessible = await this.destinationAccessibleIds(
      userId,
      candidates,
      memberships,
      hashes,
      budget,
    );
    candidates = candidates.filter((item) => accessible.has(item.Id));
    // Every supplied membership binding was checked against one fresh server hash.
    const membershipHash = hashes.values().next().value;
    const identity = (item: MediaItem) =>
      JSON.stringify([
        item.Type,
        item.Path ?? null,
        Object.entries(item.ProviderIds ?? {})
          .map(([key, value]) => [key, String(value)])
          .sort(([a], [b]) => a!.localeCompare(b!)),
        item.SeriesId ?? null,
        ...(['IndexNumber', 'ParentIndexNumber', 'IndexNumberEnd'] as const).map((field) =>
          item[field] === undefined ? null : Number(item[field]),
        ),
      ]);
    const items: MediaItem[] = [];
    const returned = new Set<string>();
    const missing: MediaItem[] = [];
    let retainedBytes = 0;
    const retain = (value: unknown, candidate: MediaItem) => {
      if (
        !isObject(value) ||
        !itemIdentifier(value.Id) ||
        value.Id !== candidate.Id ||
        returned.has(value.Id)
      )
        throw new MediaError('Jellyfin returned unexpected or repeated destination identifiers.');
      if (!isObject(value.UserData))
        throw new MediaError('Jellyfin returned destination state without a valid data object.');
      const fresh = projectMigrationItem(value);
      const cached = projectCatalogItem(candidate);
      if (identity(fresh) !== identity(cached))
        throw new CatalogChangedError(
          'Jellyfin catalog identities changed. Refresh the destination catalog and retry.',
        );
      // Derived series IDs come from the neutral catalog; the caller checks their
      // parent dependencies. Remote DTOs cannot introduce trusted membership hints.
      if (cached.SeriesProviderIds && !fresh.SeriesProviderIds)
        fresh.SeriesProviderIds = { ...cached.SeriesProviderIds };
      const libraries = memberships.get(fresh.Id);
      if (libraries !== undefined) {
        fresh.JellyportLibraryIds = [...libraries];
        fresh.JellyportLibraryConfigHash = membershipHash!;
      }
      retainedBytes += Buffer.byteLength(JSON.stringify(fresh));
      if (items.length >= MAX_CATALOG_ITEMS || retainedBytes > MAX_CATALOG_BYTES)
        throw new MediaError('Jellyfin destination state exceeds the supported migration size.');
      returned.add(fresh.Id);
      items.push(fresh);
    };
    const readBatch = async (batch: MediaItem[], signal?: AbortSignal, hasSubtitles?: boolean) =>
      this.destinationRead(
        'user_state',
        async (onAttempt) =>
          this.object(
            await this.request(
              'GET',
              'Users/' + this.id(userId) + '/Items',
              {
                Ids: batch.map((item) => item.Id).join(','),
                Fields: 'ProviderIds,Path',
                EnableUserData: 'true',
                EnableImages: 'false',
                EnableTotalRecordCount: 'false',
                Limit: batch.length,
                ...(hasSubtitles === undefined ? {} : { HasSubtitles: String(hasSubtitles) }),
              },
              undefined,
              true,
              undefined,
              { onAttempt, signal },
            ),
          ),
        signal,
      );
    for (let offset = 0; offset < candidates.length;) {
      const batch: MediaItem[] = [];
      while (offset < candidates.length && batch.length < MAX_DESTINATION_BATCH_IDS) {
        const candidate = candidates[offset]!;
        const ids = [...batch.map((item) => item.Id), candidate.Id].join(',');
        let encodedLength: number;
        try {
          encodedLength = encodeURIComponent(ids).length;
        } catch {
          throw new MediaError('Invalid destination candidate identifiers.');
        }
        if (encodedLength > MAX_ENCODED_BATCH_IDS && batch.length) break;
        if (encodedLength > MAX_ENCODED_BATCH_IDS)
          throw new MediaError('A destination candidate identifier exceeds the supported size.');
        batch.push(candidate);
        offset++;
      }
      await this.yieldRead();
      const data = await readBatch(batch);
      if (!Array.isArray(data.Items) || data.Items.length > batch.length)
        throw new MediaError('Jellyfin returned an invalid destination candidate page.');
      const allowed = new Map(batch.map((item) => [item.Id, item]));
      const seen = new Set<string>();
      for (const value of data.Items) {
        if (
          !isObject(value) ||
          !itemIdentifier(value.Id) ||
          !allowed.has(value.Id) ||
          seen.has(value.Id)
        )
          throw new MediaError('Jellyfin returned unexpected or repeated destination identifiers.');
        retain(value, allowed.get(value.Id)!);
        seen.add(value.Id);
      }
      for (const candidate of batch) if (!seen.has(candidate.Id)) missing.push(candidate);
      if (budget.checks + missing.length > MAX_DESTINATION_ACCESS_CHECKS)
        throw new MediaError(
          'Jellyfin omitted too many explicitly requested items to recover safely. Import a fresh Jellyfin matching backup and review the catalog before migrating. No item updates were started.',
        );
    }
    // Explicit-ID requests can group linked versions by presentation identity.
    // A missing DTO is not evidence of deletion or denied access. Check the same
    // item lookup as the write endpoint, then isolate an accessible version from
    // grouping with a one-ID request. Both phases share one exception budget.
    await this.destinationProbeAccess(userId, missing, budget, async (candidate, signal) => {
      // General queries hide owned/alternate versions even when only one ID is
      // requested. In Jellyfin's supported API, either HasSubtitles value includes
      // those versions; the false/true predicates are complementary for every
      // item type. Use them only after authoritative access confirmation and a
      // normal singleton omission, without invoking on-demand metadata refresh.
      for (const hasSubtitles of [undefined, false, true]) {
        if (hasSubtitles !== undefined) await this.yieldRead(signal);
        const data = await readBatch([candidate], signal, hasSubtitles);
        if (!Array.isArray(data.Items) || data.Items.length > 1)
          throw new MediaError('Jellyfin returned an invalid destination candidate page.');
        if (data.Items.length === 0) continue;
        retain(data.Items[0], candidate);
        return;
      }
      throw new MediaError(
        'Jellyfin confirmed item access but omitted its explicitly requested identity. Review the destination catalog before migrating. No item updates were started.',
      );
    });
    // Parent identities are already part of the bounded dependency read. Reuse
    // their current display names rather than issuing episode-by-episode reads.
    const seriesNames = new Map(
      items
        .filter((item) => item.Type === 'Series' && item.Name)
        .map((item) => [item.Id, item.Name!]),
    );
    for (let index = 0; index < items.length; index++) {
      if (index % 1000 === 0) await this.yieldRead();
      const item = items[index]!;
      if (!item.SeriesName && item.SeriesId && ['Episode', 'Season'].includes(item.Type ?? '')) {
        const name = seriesNames.get(item.SeriesId);
        if (name && name.length <= 2048) {
          const bytes =
            Buffer.byteLength(JSON.stringify({ ...item, SeriesName: name })) -
            Buffer.byteLength(JSON.stringify(item));
          if (retainedBytes + bytes > MAX_CATALOG_BYTES)
            throw new MediaError(
              'Jellyfin destination state exceeds the supported migration size.',
            );
          retainedBytes += bytes;
          item.SeriesName = name;
        }
      }
    }
    return items;
  }

  /** Reads per-user state beyond movies/episodes without requesting image or media streams. */
  async migrationItems(userId?: string): Promise<MediaItem[]> {
    const compact = this.kind === 'jellyfin';
    const items = await this.itemsByType(userId, MIGRATION_ITEM_TYPES, true, false, false, compact);
    const providers = new Map(
      items
        .filter((item) => item.Type === 'Series' && isObject(item.ProviderIds))
        .map((item) => [item.Id, item.ProviderIds!]),
    );
    let retainedBytes = 0;
    for (let index = 0; index < items.length; index++) {
      if (compact && index % 1000 === 0) await this.yieldRead();
      const item = items[index]!;
      const values = item.SeriesId ? providers.get(item.SeriesId) : undefined;
      if (values && !item.SeriesProviderIds) item.SeriesProviderIds = structuredClone(values);
      if (compact) {
        retainedBytes += Buffer.byteLength(JSON.stringify(item));
        if (retainedBytes > MAX_CATALOG_BYTES)
          throw new MediaError(`${this.label} catalog exceeds the supported migration size.`);
      }
    }
    return items;
  }

  /** Quick migrations need only watched playable items, while series IDs remain unfiltered. */
  async watchedItems(userId: string): Promise<MediaItem[]> {
    this.id(userId);
    const items = await this.itemsByType(
      userId,
      'Movie,Episode,Audio,MusicVideo,Video,Book,AudioBook,Trailer',
      true,
      true,
    );
    const needsSeries = new Set(
      items
        .filter((item) => item.Type === 'Episode' && item.SeriesId && !item.SeriesProviderIds)
        .map((item) => item.SeriesId),
    );
    if (needsSeries.size) {
      const series = await this.itemsByType(userId, 'Series');
      const providers = new Map(
        series
          .filter((item) => needsSeries.has(item.Id) && isObject(item.ProviderIds))
          .map((item) => [item.Id, item.ProviderIds!]),
      );
      for (const item of items) {
        const values = item.SeriesId ? providers.get(item.SeriesId) : undefined;
        if (values && !item.SeriesProviderIds) item.SeriesProviderIds = structuredClone(values);
      }
    }
    return items;
  }

  private async verifyLivePartialUserData(probe: MigrationCapabilityProbe): Promise<boolean> {
    const signal = AbortSignal.timeout(MIGRATION_CONTRACT_TIMEOUT_MS);
    const options = { signal, retry: false, timeoutMs: MIGRATION_CONTRACT_TIMEOUT_MS };
    const server = await this.systemInfo(options);
    if (!probe.serverId || server.Id !== probe.serverId || server.ProductName !== 'Jellyfin Server')
      return false;

    this.id(probe.userId);
    const path = `UserItems/${this.id(probe.itemId)}/UserData`;
    const params = { userId: probe.userId };
    // ASP.NET reports the methods registered for this exact route in Allow on
    // a plain OPTIONS 405. CORS policy responses do not establish route support.
    const allow = await this.request(
      'OPTIONS',
      path,
      params,
      undefined,
      'allowedMethods',
      undefined,
      options,
    );
    if (typeof allow !== 'string' || allow.length > 64) return false;
    const methods = new Set(allow.split(',').map((method) => method.trim().toUpperCase()));
    if (methods.size !== 2 || !methods.has('GET') || !methods.has('POST')) return false;

    const state = await this.request('GET', path, params, undefined, true, undefined, options);
    if (
      !isObject(state) ||
      typeof state.Played !== 'boolean' ||
      typeof state.IsFavorite !== 'boolean'
    )
      return false;
    if (state.ItemId === probe.itemId) return true;
    const guid = /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
    return (
      typeof state.ItemId === 'string' &&
      guid.test(state.ItemId) &&
      guid.test(probe.itemId) &&
      state.ItemId.replaceAll('-', '').toLowerCase() ===
        probe.itemId.replaceAll('-', '').toLowerCase()
    );
  }

  private async readMigrationCapabilities(
    probe?: MigrationCapabilityProbe,
  ): Promise<MigrationCapabilities> {
    if (this.kind !== 'jellyfin')
      return { userData: false, privatePlaylists: false, playlistDuplicates: false };
    let document: unknown;
    try {
      document = await this.request(
        'GET',
        'api-docs/openapi.json',
        undefined,
        undefined,
        true,
        undefined,
        {
          retry: false,
          timeoutMs: MIGRATION_CONTRACT_TIMEOUT_MS,
        },
      );
      if (!isObject(document)) throw new MediaError('Jellyfin returned an invalid API response.');
    } catch (error) {
      // Official Jellyfin implements this fixed POST as a partial merge. A
      // plugin or proxy can block its generated docs while the route still works.
      // A readable but incompatible contract is authoritative and never falls back.
      if (
        probe &&
        !this.controller.signal.aborted &&
        !(error instanceof MediaError && [429, 503].includes(error.statusCode ?? 0)) &&
        (await this.verifyLivePartialUserData(probe).catch(() => false))
      )
        return { userData: true, privatePlaylists: false, playlistDuplicates: false };
      if (error instanceof MediaError)
        throw new MediaError(
          `${MIGRATION_CONTRACT_READ_ERROR} ${error.message}`,
          error.statusCode,
          error.retryAfterMs,
        );
      throw new MediaError(MIGRATION_CONTRACT_READ_ERROR);
    }
    return jellyfinWriteCapabilities(document);
  }

  async migrationCapabilities(probe?: MigrationCapabilityProbe): Promise<MigrationCapabilities> {
    if (!this.capabilities) {
      const capabilities = this.readMigrationCapabilities(probe);
      this.capabilities = capabilities;
      // A temporary read failure must not permanently disable retries for this client.
      void capabilities.catch(() => {
        if (this.capabilities === capabilities) this.capabilities = undefined;
      });
    }
    return this.capabilities;
  }

  async updateUserData(userId: string, itemId: string, patch: MediaUserDataPatch): Promise<void> {
    const body = writableUserData(patch, true);
    this.id(userId);
    const id = this.id(itemId);
    if (!(await this.migrationCapabilities()).userData)
      throw new MediaError(USER_DATA_CONTRACT_ERROR);
    await this.request('POST', `UserItems/${id}/UserData`, { userId }, body, false);
  }

  async userData(userId: string, itemId: string): Promise<MediaUserDataPatch> {
    this.id(userId);
    if (!(await this.migrationCapabilities()).userData)
      throw new MediaError(USER_DATA_CONTRACT_ERROR);
    return writableUserData(
      await this.request('GET', `UserItems/${this.id(itemId)}/UserData`, { userId }),
    );
  }

  async playlists(userId: string): Promise<MediaPlaylist[]> {
    const items = await this.itemsByType(userId, 'Playlist');
    if (items.some((item) => typeof item.Name !== 'string' || !item.Name.trim()))
      throw new MediaError(`${this.label} returned playlists without names.`);
    return items as MediaPlaylist[];
  }

  /** Playlist entry IDs are occurrence IDs; ordinary media IDs must never be deduplicated here. */
  async playlistItems(playlistId: string, userId: string): Promise<MediaItem[]> {
    this.id(userId);
    const path = `Playlists/${this.id(playlistId)}/Items`;
    const items: MediaItem[] = [];
    const seenPages = new Set<string>();
    let start = 0;
    let retainedBytes = 0;
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize < 1)
      throw new MediaError('Invalid media pagination size.');
    const pageSize = Math.min(this.kind === 'emby' ? 100 : 500, this.pageSize);
    while (true) {
      const params = {
        userId,
        Fields: 'ProviderIds,Path',
        EnableUserData: 'true',
        EnableImages: 'false',
        StartIndex: start,
        Limit: pageSize,
      };
      const data =
        this.kind === 'emby'
          ? await this.readPage('playlist_items', path, params)
          : this.object(await this.request('GET', path, params));
      if (
        !Array.isArray(data.Items) ||
        data.Items.some((item) => !isObject(item) || typeof item.Id !== 'string' || !item.Id)
      )
        throw new MediaError(`${this.label} returned an invalid playlist page.`);
      const page = data.Items as MediaItem[];
      if (!page.length) break;
      // Jellyfin's PlaylistItemId can equal the media ID, including repeated occurrences.
      // Keep every entry and bound pagination using the server's total count instead.
      const total = data.TotalRecordCount;
      const hasTotal = typeof total === 'number' && Number.isSafeInteger(total) && total >= 0;
      if (hasTotal && total > 100_000)
        throw new MediaError(`${this.label} playlist exceeds the supported migration size.`);
      if (!hasTotal) {
        const signature = JSON.stringify(page.map((item) => item.Id));
        if (seenPages.has(signature))
          throw new MediaError(`${this.label} repeated a playlist page; refresh and retry.`);
        seenPages.add(signature);
      }
      if (page.length > pageSize)
        throw new MediaError(`${this.label} returned an oversized playlist page.`);
      for (const item of page) {
        retainedBytes += Buffer.byteLength(JSON.stringify(item));
        if (items.length >= MAX_MIGRATION_STATE_ITEMS || retainedBytes > MAX_MIGRATION_STATE_BYTES)
          throw new MediaError(`${this.label} playlist exceeds the supported migration size.`);
        items.push(item);
      }
      start += page.length;
      if (start > 100_000)
        throw new MediaError(`${this.label} playlist exceeds the supported migration size.`);
      if ((hasTotal && start >= total) || (!hasTotal && page.length < pageSize)) break;
    }
    return items;
  }

  async createPlaylist(
    userId: string,
    name: string,
    mediaType?: string,
    ids: string[] = [],
  ): Promise<MediaPlaylist> {
    this.id(userId);
    if (typeof name !== 'string' || !name.trim() || name.length > 512)
      throw new MediaError('A playlist name of at most 512 characters is required.');
    if (mediaType !== undefined && !PLAYLIST_MEDIA_TYPES.has(mediaType))
      throw new MediaError('Unsupported playlist media type.');
    if (
      !Array.isArray(ids) ||
      ids.length > 100_000 ||
      ids.some((id) => typeof id !== 'string' || !id || id.length > 128 || /[,\r\n\u0000]/.test(id))
    )
      throw new MediaError('Create playlists with at most 100,000 valid item identifiers.');
    const body = {
      Name: name,
      UserId: userId,
      Ids: ids,
      Users: [],
      IsPublic: false,
      ...(mediaType ? { MediaType: mediaType } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 4 * 1024 * 1024)
      throw new MediaError('The private playlist creation request exceeds the supported size.');
    const capabilities = await this.migrationCapabilities();
    if (!capabilities.privatePlaylists) throw new MediaError(PRIVATE_PLAYLIST_CONTRACT_ERROR);
    const result = this.object(await this.request('POST', 'Playlists', undefined, body));
    if (typeof result.Id !== 'string' || !result.Id)
      throw new MediaError(
        'Jellyfin returned an invalid playlist creation response. Check before retrying.',
      );
    return {
      Id: result.Id,
      Name: name,
      Type: 'Playlist',
      ...(mediaType ? { MediaType: mediaType } : {}),
    };
  }

  async addPlaylistItems(playlistId: string, userId: string, ids: string[]): Promise<void> {
    this.id(userId);
    const id = this.id(playlistId);
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      ids.some(
        (item) =>
          typeof item !== 'string' || !item || item.length > 128 || /[,\r\n\u0000]/.test(item),
      )
    )
      throw new MediaError('Add between 1 and 100 valid playlist item identifiers at a time.');
    const capabilities = await this.migrationCapabilities();
    if (!capabilities.appendPlaylistItems)
      throw new MediaError(
        'Jellyfin does not expose a verified playlist append contract at /api-docs/openapi.json.',
      );
    if (!capabilities.playlistDuplicates && new Set(ids).size !== ids.length)
      throw new MediaError('Jellyfin does not confirm support for duplicate playlist entries.');
    await this.request(
      'POST',
      `Playlists/${id}/Items`,
      { userId, ids: ids.join(',') },
      undefined,
      false,
    );
  }

  async userImage(userId: string): Promise<MediaUserImage | null> {
    return (await this.request(
      'GET',
      `Users/${this.id(userId)}/Images/Primary`,
      { Format: 'Png', MaxWidth: 256, MaxHeight: 256 },
      undefined,
      'image',
    )) as MediaUserImage | null;
  }

  async setUserImage(userId: string, image: MediaUserImage): Promise<void> {
    if (this.kind !== 'jellyfin')
      throw new MediaError('Profile image migration is supported only on Jellyfin.');
    const valid = validateImage(image);
    await this.request(
      'POST',
      `Users/${this.id(userId)}/Images/Primary`,
      undefined,
      Buffer.from(valid.data).toString('base64'),
      false,
      valid.contentType,
    );
  }
  async createUser(name: string, password: string): Promise<MediaUser> {
    if (this.kind !== 'jellyfin')
      throw new MediaError('Account creation is supported only on Jellyfin.');
    if (!name.trim() || !password)
      throw new MediaError('A username and nonempty password are required.');
    return this.validUser(
      await this.request('POST', 'Users/New', undefined, { Name: name, Password: password }),
    );
  }
  async verifyCreatedAccount(
    serverId: string,
    userId: string,
    username: string,
    generated: string,
  ) {
    if (this.kind !== 'jellyfin') return false;
    const { JellyfinAuthClient } = await import('./jellyfin-auth.js');
    const verifier = new JellyfinAuthClient({
      transport: this.transport,
      timeoutMs: Math.min(this.timeoutMs, 10_000),
    });
    return verifier.verifyCreatedAccount(
      this.baseUrl,
      serverId,
      userId,
      username,
      generated,
      this.controller.signal,
    );
  }
  async renameUser(userId: string, name: string, configuration: JsonObject): Promise<void> {
    if (this.kind !== 'jellyfin' || !name.trim() || !isObject(configuration))
      throw new MediaError('A Jellyfin username and current account configuration are required.');
    // UpdateUser also updates configuration. Never submit a default/empty replacement
    // for an omitted live configuration, and never send credentials or policy here.
    await this.request(
      'POST',
      'Users',
      { userId: this.id(userId) },
      { Id: userId, Name: name, Configuration: structuredClone(configuration) },
      false,
    );
  }
  async clonePlayedItems(userId: string): Promise<MediaItem[]> {
    if (this.kind !== 'jellyfin') throw new MediaError('Account cloning requires Jellyfin.');
    this.id(userId);
    const started = performance.now();
    const result: MediaItem[] = [];
    const seen = new Set<string>();
    let bytes = 0;
    let start = 0;
    const pageSize = Math.min(100, this.pageSize);
    if (!Number.isSafeInteger(pageSize) || pageSize < 1)
      throw new MediaError('Invalid account clone page size.');
    const playable = new Set([
      'Movie',
      'Episode',
      'Audio',
      'MusicVideo',
      'Video',
      'Book',
      'AudioBook',
      'Trailer',
    ]);
    // SortName is the documented common order. No undocumented Id sort/cursor is
    // assumed; concurrent library edits can shift OFFSET pages and repeated IDs fail.
    while (true) {
      if (performance.now() - started > 5 * 60_000)
        throw new MediaError('Reading account clone history reached its five-minute safety limit.');
      await this.yieldRead();
      if (start && this.catalogIdleMs > 0)
        await delay(this.catalogIdleMs, undefined, { signal: this.controller.signal });
      const data = await this.destinationRead('user_state', async (onAttempt) =>
        this.object(
          await this.request(
            'GET',
            'Items',
            {
              UserId: userId,
              IsPlayed: 'true',
              Recursive: 'true',
              IncludeItemTypes: [...playable].join(','),
              Fields: 'ProviderIds,Path',
              EnableImages: 'false',
              EnableUserData: 'true',
              EnableTotalRecordCount: 'false',
              CollapseBoxSetItems: 'false',
              SortBy: 'SortName',
              SortOrder: 'Ascending',
              StartIndex: start,
              Limit: pageSize,
            },
            undefined,
            true,
            undefined,
            { onAttempt },
          ),
        ),
      );
      if (!Array.isArray(data.Items) || data.Items.length > pageSize)
        throw new MediaError('Jellyfin returned an invalid account clone history page.');
      if (!data.Items.length) break;
      for (const value of data.Items) {
        const item = projectMigrationItem(value);
        if (!playable.has(item.Type ?? '') || item.UserData?.Played !== true || seen.has(item.Id))
          throw new MediaError('Jellyfin returned unexpected or repeated account clone history.');
        bytes += Buffer.byteLength(JSON.stringify(item));
        if (result.length >= MAX_MIGRATION_STATE_ITEMS || bytes > MAX_MIGRATION_STATE_BYTES)
          throw new MediaError('Account clone history exceeds its supported size.');
        seen.add(item.Id);
        result.push(item);
      }
      start += data.Items.length;
      // A short page may be a server-side cap; continue to an empty page.
    }
    return result;
  }
  async setPassword(id: string, password: string): Promise<void> {
    if (this.kind !== 'jellyfin' || !password)
      throw new MediaError('A nonempty Jellyfin password is required.');
    await this.request(
      'POST',
      `Users/${this.id(id)}/Password`,
      undefined,
      { CurrentPw: '', NewPw: password, ResetPassword: false },
      false,
    );
  }
  async setPolicy(id: string, policy: JsonObject): Promise<void> {
    await this.request('POST', `Users/${this.id(id)}/Policy`, undefined, policy, false);
  }
  async setConfiguration(id: string, configuration: JsonObject): Promise<void> {
    await this.request(
      'POST',
      `Users/${this.id(id)}/Configuration`,
      undefined,
      configuration,
      false,
    );
  }
  /** Shared account-wide Home preferences used by Web and compatible apps use this legacy client ID. */
  async displayPreferences(userId: string): Promise<JsonObject> {
    this.id(userId);
    return this.object(
      await this.request('GET', 'DisplayPreferences/usersettings', { userId, client: 'emby' }),
    );
  }
  async setDisplayPreferences(userId: string, preferences: JsonObject): Promise<void> {
    if (this.kind !== 'jellyfin')
      throw new MediaError('Display preference updates are supported only on Jellyfin.');
    this.id(userId);
    if (!isObject(preferences)) throw new MediaError('Valid display preferences are required.');
    await this.request(
      'POST',
      'DisplayPreferences/usersettings',
      { userId, client: 'emby' },
      preferences,
      false,
    );
  }
  async markPlayed(userId: string, itemId: string, datePlayed?: string): Promise<void> {
    const date = datePlayed === undefined ? undefined : dateValue(datePlayed);
    await this.request(
      'POST',
      `Users/${this.id(userId)}/PlayedItems/${this.id(itemId)}`,
      date ? { DatePlayed: date.replace(/[-:TZ.]/g, '').slice(0, 14) } : undefined,
      undefined,
      false,
    );
  }
  async markFavorite(userId: string, itemId: string): Promise<void> {
    await this.request(
      'POST',
      `Users/${this.id(userId)}/FavoriteItems/${this.id(itemId)}`,
      undefined,
      undefined,
      false,
    );
  }
}
