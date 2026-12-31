// Rebuilds a synthetic Jellyport 0.45.0 data volume from its committed text form. See README.md.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

export const VARIANTS = [
  'full',
  'no-discord',
  'fresh',
  'emby-never-verified',
  'emby-cleared',
  'emby-disconnected',
  'emby-no-key',
  'emby-address-only',
  'emby-no-address',
  'signin-reset',
  'signin-reset-moved',
  'discord-off',
] as const;
export type OldVolumeVariant = (typeof VARIANTS)[number];
export const VOLUME_FILES = [
  'jellyport.db',
  'jellyport.db-shm',
  'jellyport.db-wal',
  'secret.key',
] as const;
export type OldVolumeFile = (typeof VOLUME_FILES)[number];

/** The values the new app looks for in an old volume, in plain text and exactly as the old app left
 *  them, so an address or key can be empty. All of them are invented. */
export interface CarriedValues {
  sign_in: 'configured' | 'pending' | null;
  jellyfin: {
    /** `settings.jellyfin_url`. */
    settings_address: string;
    /** `auth_state.serverUrl`. The two differ after a sign-in reset to a new address: this one is
     *  then the newer. */
    sign_in_address: string | null;
    api_key: string;
    /** Null while sign-in is pending, which is where the old app keeps the name. */
    api_key_name: string | null;
    server_id: string;
    public_address: string;
    template_account_id: string;
  } | null;
  /** Null when the settings hold neither an address nor a key and there is no `emby` identity row.
   *  A null server ID means that the old app never verified which server this is. */
  emby: { address: string; api_key: string; server_id: string | null } | null;
  path_mappings: { source: string; target: string }[];
  /** The old owner's own switch. A saved token does not mean that Discord was in use. */
  discord_enabled: boolean;
  discord: { token: string; application_id: string; server_id: string } | null;
  roles: {
    plans: { name: string; role_id: string; accounts: number }[];
    verified_role_id: string;
    tos_role_id: string;
  } | null;
}

export interface OldVolumeManifest {
  variant: OldVolumeVariant;
  /** What the volume holds, in a sentence. */
  holds: string;
  written_by: { version: string; commit: string };
  upgraded_from?: { version: string; commit: string };
  /** What the old source ran on. The packages came from the checkout that made the volume. */
  runtime: { node: string; sqlite: string; packages: Record<string, string> };
  user_version: number;
  files: Record<OldVolumeFile, { bytes: number; sha256: string }>;
  /** What a correct reader finds, using the database together with its -wal. */
  carried: CarriedValues;
  /** The decrypted sign-in row, without its random `generation`. */
  auth_state: Record<string, string>;
  /** Every decrypted media_server_identities row by kind. An upgraded volume can lack `jellyfin`. */
  identity_rows: Record<string, Record<string, string>>;
  /** What a reader that ignores the -wal finds. Null means that there is no table to read. */
  without_wal: {
    differs: string[];
    carried: CarriedValues | null;
    tables: Record<string, number>;
  };
  /** Present in the old settings and deliberately left behind. */
  not_carried: { automatic_switches: Record<string, boolean> | null };
  tables: Record<string, number>;
}

/** Writes the files of a volume, mode 0600, into an empty folder and returns its manifest. */
export function materializeOldVolume(
  variant: OldVolumeVariant,
  directory: string,
): OldVolumeManifest {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (readdirSync(directory).length)
    throw new Error('An old volume can only be written into an empty folder.');
  const source = join(import.meta.dirname, variant);
  for (const name of VOLUME_FILES) {
    const text = readFileSync(join(source, name + '.br.b64'), 'utf8');
    writeFileSync(join(directory, name), brotliDecompressSync(Buffer.from(text, 'base64')), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  return JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8')) as OldVolumeManifest;
}
