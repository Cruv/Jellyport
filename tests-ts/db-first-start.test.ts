import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { Records, SettingValues } from '../server/contracts.js';
import { SecretCipher } from '../server/crypto.js';
import { openRecords } from '../server/db/index.js';
import { openDataFolder, type FirstStartStep, type OpenHooks } from '../server/db/open.js';
import { SETTING_NAMES, type FirstStart } from '../server/http/answers.js';
import {
  materializeOldVolume,
  VARIANTS,
  type OldVolumeManifest,
  type OldVolumeVariant,
} from './fixtures/old-volume/index.js';

const STEPS: readonly FirstStartStep[] = [1, 2, 3, 4, 5, 6, 7, 8, 9];
let folder: string;
const opened: Records[] = [];
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'jellyport-first-start-'))));
afterEach(() => {
  for (const records of opened.splice(0)) records.close();
  rmSync(folder, { recursive: true, force: true });
});

async function start(hooks: OpenHooks = {}): Promise<Records> {
  const records = await openDataFolder({ data_dir: folder, observe_only: false }, hooks);
  opened.push(records);
  return records;
}
/** Everything about the files that are not ours: bytes, size, inode, mode and times. */
function originals() {
  return Object.fromEntries(
    readdirSync(folder)
      .filter((name) => !name.startsWith('jellyport-1'))
      .sort()
      .map((name) => {
        const path = join(folder, name);
        const { size, ino, mode, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
        const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
        return [name, { sha256, size, ino, mode, mtimeNs, ctimeNs }];
      }),
  );
}
const ours = () =>
  readdirSync(folder)
    .filter((name) => name.startsWith('jellyport-1'))
    .sort();
function allSettings(records: Records) {
  return Object.fromEntries(
    SETTING_NAMES.map((name) => [name, records.setting(name)]),
  ) as unknown as SettingValues;
}
const OFF = { on_since: null, ever_on: false };

/** Changes an old volume with the old cipher, as only an old or damaged installation could be. */
function alter(change: (old: OldDatabase) => void) {
  const db = new DatabaseSync(join(folder, 'jellyport.db'));
  const cipher = new SecretCipher(readFileSync(join(folder, 'secret.key'), 'utf8'));
  const at = (row: string) =>
    ({
      settings: ['settings', 'id', 1],
      auth: ['auth_state', 'id', 1],
      emby: ['media_server_identities', 'kind', 'emby'],
      jellyfin: ['media_server_identities', 'kind', 'jellyfin'],
    })[row] as [string, string, string | number];
  try {
    change({
      db,
      edit(row, values) {
        const [table, column, value] = at(row);
        const found = db.prepare(`SELECT encrypted FROM ${table} WHERE ${column} = ?`).get(value)!;
        const next = { ...cipher.decrypt<object>(found.encrypted as Uint8Array), ...values };
        db.prepare(`UPDATE ${table} SET encrypted = ? WHERE ${column} = ?`).run(
          cipher.encrypt(next),
          value,
        );
      },
      damage(row) {
        const [table, column, value] = at(row);
        db.prepare(`UPDATE ${table} SET encrypted = ? WHERE ${column} = ?`).run(
          Buffer.from('damaged'),
          value,
        );
      },
      remove(row) {
        const [table, column, value] = at(row);
        db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(value);
      },
    });
  } finally {
    db.close();
  }
}
type OldRowName = 'settings' | 'auth' | 'emby' | 'jellyfin';
interface OldDatabase {
  db: DatabaseSync;
  edit(row: OldRowName, values: object): void;
  damage(row: OldRowName): void;
  remove(row: OldRowName): void;
}

const NOTHING = {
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
  plans: {
    required_role_ids: [],
    plans: [
      { id: 'sloop', name: 'Sloop', role_id: null, slots: 1 },
      { id: 'brigantine', name: 'Brigantine', role_id: null, slots: 2 },
      { id: 'galleon', name: 'Galleon', role_id: null, slots: 3 },
    ],
  },
  switches: { make: OFF, turn_off: OFF },
  backups: { jellyfin: { hour: 3, minute: 0 }, emby_history: { hour: 5, minute: 0 }, keep: 7 },
  folders: [],
};

/** What the manifest of a volume, written by the old application, means for the new one. */
function expected(manifest: OldVolumeManifest) {
  const { carried, identity_rows } = manifest;
  if (!carried.jellyfin)
    return { ...NOTHING, first_start: { code: 'new_installation', at: expect.any(String) } };
  const { jellyfin, emby, discord, roles } = carried;
  const configured = carried.sign_in === 'configured';
  const url = emby?.address || null;
  const key = emby?.api_key || null;
  const server_id = url ? (emby?.server_id ?? null) : null;
  return {
    ...NOTHING,
    signin: { state: carried.sign_in },
    jellyfin: {
      state: configured ? 'connected' : 'not_connected',
      url: configured ? jellyfin.settings_address : jellyfin.sign_in_address,
      key: jellyfin.api_key,
      server_id: jellyfin.server_id,
      key_name: jellyfin.api_key_name,
      public_url: jellyfin.public_address,
      template_id: jellyfin.template_account_id,
    },
    emby: {
      state: url && key && server_id ? 'connected' : 'not_connected',
      url,
      key,
      server_id,
    },
    discord: discord
      ? {
          on: carried.discord_enabled,
          token: discord.token,
          application_id: discord.application_id,
          server_id: discord.server_id,
        }
      : NOTHING.discord,
    plans: roles
      ? {
          required_role_ids: [roles.verified_role_id, roles.tos_role_id],
          plans: roles.plans.map((plan) => ({
            id: plan.name.toLowerCase(),
            name: plan.name,
            role_id: plan.role_id,
            slots: plan.accounts,
          })),
        }
      : NOTHING.plans,
    folders: carried.path_mappings,
    first_start: {
      code: 'connections_carried',
      at: expect.any(String),
      parts: {
        signin: configured ? 'carried' : 'absent',
        jellyfin: 'carried',
        emby: url || key ? 'carried' : 'absent',
        discord: discord ? 'carried' : 'absent',
        plans: roles ? 'carried' : 'absent',
        folders: carried.path_mappings.length ? 'carried' : 'absent',
      },
      emby_was_cleared: 'unverified_emby' in identity_rows,
      server_id_disagreed: false,
    },
  };
}

describe.each(VARIANTS)('the first start on the %s volume', (variant) => {
  it('carries the connections once, with both switches off, and leaves the old files alone', async () => {
    const manifest = materializeOldVolume(variant, folder);
    // Whoever opens an original for writing fails here, before any byte is compared.
    for (const name of readdirSync(folder)) chmodSync(join(folder, name), 0o400);
    const before = originals();

    let records = await start();
    const found = allSettings(records);
    expect(found).toEqual(expected(manifest));
    expect(found.switches).toEqual({ make: OFF, turn_off: OFF });
    expect(originals()).toEqual(before);
    expect(ours().filter((name) => !/-(wal|shm)$/.test(name))).toEqual([
      'jellyport-1.db',
      'jellyport-1.key',
      'jellyport-1.lock',
    ]);
    for (const name of ours()) expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);

    // A second start reads the old volume no more.
    records.close();
    for (const name of Object.keys(before)) rmSync(join(folder, name));
    records = await start();
    expect(allSettings(records)).toEqual(found);
  });
});

it('compares with the originals as a writable open would leave them', () => {
  materializeOldVolume('full', folder);
  const before = originals();
  const db = new DatabaseSync(join(folder, 'jellyport.db'));
  db.prepare('SELECT count(*) FROM settings').get();
  db.close();
  expect(originals()).not.toEqual(before);
});

it('starts with both switches off although every old switch was on', async () => {
  const manifest = materializeOldVolume('full', folder);
  expect(manifest.not_carried.automatic_switches).toEqual({
    auto_create_new_subscribers: true,
    auto_provision: true,
    auto_disable: true,
  });
  expect((await start()).setting('switches')).toEqual({ make: OFF, turn_off: OFF });
});

it('offers the address of the reset for pairing, not the older one of the settings', async () => {
  materializeOldVolume('signin-reset-moved', folder);
  const records = await start();
  expect(records.setting('signin')).toEqual({ state: 'pending' });
  expect(records.setting('jellyfin')).toMatchObject({
    state: 'not_connected',
    url: 'http://jellyfin-moved.old-volume.test:8096',
    server_id: '0000000000000000000000000001e11f',
  });
});

it('keeps Discord off if it was switched off, with its token and IDs', async () => {
  materializeOldVolume('discord-off', folder);
  expect((await start()).setting('discord')).toMatchObject({
    on: false,
    token: expect.stringMatching(/^NOT_A_REAL_DISCORD_TOKEN/),
    server_id: '1200000000000000001',
  });
});

it('says that the owner had cleared an unverified Emby address, and carries none', async () => {
  materializeOldVolume('emby-cleared', folder);
  const records = await start();
  expect(records.setting('emby')).toEqual(NOTHING.emby);
  expect(records.setting('first_start')).toMatchObject({ emby_was_cleared: true });
});

describe('an old volume that no version left like this', () => {
  async function altered(change: (old: OldDatabase) => void, variant: OldVolumeVariant = 'full') {
    materializeOldVolume(variant, folder);
    alter(change);
    const before = originals();
    const records = await start();
    expect(originals()).toEqual(before);
    return allSettings(records);
  }
  const parts = (found: SettingValues) =>
    (found.first_start as Extract<FirstStart, { parts: unknown }>).parts;

  it('takes the server ID of the sign-in row if the identity row names another', async () => {
    const found = await altered((old) => old.edit('jellyfin', { id: 'another-server' }));
    expect(found.signin.state).toBe('configured');
    expect(found.jellyfin.server_id).toBe('0000000000000000000000000001e11f');
    expect(found.first_start).toMatchObject({ server_id_disagreed: true });
  });

  it('carries the settings without a sign-in row, and asks to pair Jellyfin again', async () => {
    const found = await altered((old) => old.remove('auth'));
    expect(found.signin.state).toBe('pending');
    expect(found.jellyfin).toMatchObject({
      state: 'not_connected',
      url: 'http://jellyfin.old-volume.test:8096',
      key: 'synthetic-jellyfin-key-second',
      server_id: null,
    });
    expect(found.emby.state).toBe('connected');
    expect(parts(found)).toMatchObject({ signin: 'absent', jellyfin: 'carried' });
  });

  it('names a sign-in row that cannot be read, and carries the rest', async () => {
    const found = await altered((old) => old.damage('auth'));
    expect(found.signin.state).toBe('pending');
    expect(parts(found)).toMatchObject({ signin: 'unreadable', jellyfin: 'carried' });
  });

  it.each([
    ['emby', { emby_url: 5 }],
    ['emby', { emby_url: 'ftp://emby.old-volume.test' }],
    ['discord', { discord_guild_id: 'not a number' }],
    ['discord', { discord_enabled: 'yes' }],
    ['plans', { membership_tiers: [{ id: 'sloop', name: 'Sloop', account_limit: 9 }] }],
    ['plans', { onboarding_roles: [] }],
    ['folders', { path_mappings: [{ source: '/only/one' }] }],
  ] as const)('loses only the part %s if its shape is %j', async (name, values) => {
    const found = await altered((old) => old.edit('settings', values));
    const others = Object.entries(parts(found)).filter(([part]) => part !== name);
    expect(parts(found)[name]).toBe('unreadable');
    expect(others.map(([, state]) => state)).toEqual(Array(5).fill('carried'));
    expect(found[name]).toEqual(NOTHING[name]);
    expect(found.signin.state).toBe('configured');
  });

  it('keeps what the sign-in row says if the Jellyfin settings cannot be used', async () => {
    const found = await altered((old) => old.edit('settings', { jellyfin_api_key: 7 }));
    expect(found.signin.state).toBe('pending');
    expect(found.jellyfin).toMatchObject({
      state: 'not_connected',
      key: null,
      server_id: '0000000000000000000000000001e11f',
    });
    expect(parts(found)).toMatchObject({ signin: 'unreadable', jellyfin: 'unreadable' });
  });

  it('leaves out only a public address or a template that makes no sense', async () => {
    const found = await altered((old) =>
      old.edit('settings', { jellyfin_public_url: 'nowhere', template_user_id: 3 }),
    );
    expect(found.signin.state).toBe('configured');
    expect(found.jellyfin).toMatchObject({ public_url: null, template_id: null });
  });

  it('loses Emby if its identity row cannot be read', async () => {
    const found = await altered((old) => old.damage('emby'));
    expect(found.emby).toEqual(NOTHING.emby);
    expect(parts(found)).toMatchObject({ emby: 'unreadable', jellyfin: 'carried' });
  });

  it('does not use the Emby server ID of another address', async () => {
    const found = await altered((old) =>
      old.edit('settings', { emby_url: 'http://emby.old-volume.test:8096' }),
    );
    // That address is still in the `storage` field of the row, which must not count.
    expect(found.emby).toMatchObject({ state: 'not_connected', server_id: null });
  });

  it('carries the rest of an old installation without a template account', async () => {
    const found = await altered((old) =>
      old.edit('settings', { template_user_id: '', default_role_id: 'saved-role' }),
    );
    expect(found.signin.state).toBe('configured');
    expect(found.jellyfin).toMatchObject({ state: 'connected', template_id: null });
  });

  it('starts as new if the settings row cannot be read and nothing else is left', async () => {
    const found = await altered((old) => old.damage('settings'));
    expect(found).toEqual({
      ...NOTHING,
      first_start: { code: 'old_connections_unreadable', at: expect.any(String) },
    });
  });

  it('gives missing fields the old defaults: plans of 1, 2 and 3 accounts', async () => {
    const found = await altered((old) => {
      const cipher = new SecretCipher(readFileSync(join(folder, 'secret.key'), 'utf8'));
      old.db
        .prepare('UPDATE settings SET encrypted = ?')
        .run(cipher.encrypt({ emby_api_key: 'only-this', onboarding_roles: null }));
    });
    expect(found.plans).toEqual(NOTHING.plans);
    expect(found.emby).toMatchObject({ state: 'not_connected', key: 'only-this', url: null });
    expect(found.discord).toEqual(NOTHING.discord);
    expect(found.folders).toEqual([]);
  });

  it('gives the default plans their roles if the old settings name no plans', async () => {
    const found = await altered((old) => old.edit('settings', { membership_tiers: undefined }));
    expect(found.plans.plans).toEqual([
      { id: 'sloop', name: 'Sloop', role_id: '1200000000000000005', slots: 1 },
      { id: 'brigantine', name: 'Brigantine', role_id: '1200000000000000006', slots: 2 },
      { id: 'galleon', name: 'Galleon', role_id: '1200000000000000007', slots: 3 },
    ]);
  });
});

describe('an old installation that cannot be used', () => {
  const unreadable = { code: 'old_connections_unreadable', at: expect.any(String) };

  it('reads the settings that the original Python application wrote', async () => {
    writeFileSync(join(folder, 'secret.key'), 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=');
    const db = new DatabaseSync(join(folder, 'jellyport.db'));
    db.exec('CREATE TABLE settings(id INTEGER PRIMARY KEY, encrypted BLOB NOT NULL)');
    db.prepare('INSERT INTO settings VALUES (1, ?)').run(
      Buffer.from(
        'gAAAAABqxrBaaTHcaSoXTnxgaTOaboJ723_OwCCRMu-D57xi5pO-CJOsNhqPhOS3yxbXa15QwYGT21have55lAJrUSrPyYh2DmnsHeZo6iK634TxEYW1W3Eg5zKEsLI0gSVkGtFmHLNDmVn8WOzoB84-sVYNryMOTQ==',
      ),
    );
    db.close();
    const records = await start();
    expect(records.setting('emby')).toMatchObject({ key: 'legacy-test-key', url: null });
    expect(records.setting('first_start')).toMatchObject({
      code: 'connections_carried',
      parts: { signin: 'absent', jellyfin: 'absent', emby: 'carried' },
    });
  });

  it.each([
    ['is missing', null],
    ['is another key', Buffer.alloc(32, 9).toString('base64url')],
    ['is damaged', 'damaged'],
    ['is empty', ''],
  ])('starts as new if the old key %s, and never blames the new one', async (_, content) => {
    materializeOldVolume('full', folder);
    if (content === null) rmSync(join(folder, 'secret.key'));
    else writeFileSync(join(folder, 'secret.key'), content);
    const before = originals();
    const records = await start();
    expect(allSettings(records)).toEqual({ ...NOTHING, first_start: unreadable });
    expect(originals()).toEqual(before);
  });

  it('starts as new if the old database is no database', async () => {
    materializeOldVolume('full', folder);
    rmSync(join(folder, 'jellyport.db-wal'));
    writeFileSync(join(folder, 'jellyport.db'), 'not a database '.repeat(1000));
    const before = originals();
    expect((await start()).setting('first_start')).toEqual(unreadable);
    expect(originals()).toEqual(before);
  });

  it('starts as a new installation in an empty folder, and in one with only an old key', async () => {
    const fresh = { code: 'new_installation', at: expect.any(String) };
    writeFileSync(join(folder, 'secret.key'), 'left over');
    expect(allSettings(await start())).toEqual({ ...NOTHING, first_start: fresh });
    const inside = await openRecords({
      data_dir: join(folder, 'made #1/50% here?'),
      observe_only: false,
    });
    opened.push(inside);
    expect(allSettings(inside)).toEqual({ ...NOTHING, first_start: fresh });
    inside.close();
    // Reading before writing takes the folder as a name, not as part of an address.
    const again = await openRecords({
      data_dir: join(folder, 'made #1/50% here?'),
      observe_only: false,
    });
    opened.push(again);
    expect(again.setting('first_start')).toEqual(fresh);
  });
});

describe('a stop during the first start', () => {
  const stopped = new Error('stopped by the test');

  it.each(STEPS)('after step %i by an error leaves nothing half done', async (step) => {
    const manifest = materializeOldVolume('full', folder);
    const before = originals();
    const stop = (at: FirstStartStep) => {
      if (at === step) throw stopped;
    };
    await expect(start({ after: stop })).rejects.toBe(stopped);
    expect(originals()).toEqual(before);
    // The key is written in step 2 and used again; the database is there only after the rename.
    expect(ours()).toEqual([
      ...(step === 9 ? ['jellyport-1.db'] : []),
      ...(step >= 2 ? ['jellyport-1.key'] : []),
      'jellyport-1.lock',
    ]);
    const key = step >= 2 ? readFileSync(join(folder, 'jellyport-1.key'), 'utf8') : null;

    expect(allSettings(await start())).toEqual(expected(manifest));
    if (key !== null) expect(readFileSync(join(folder, 'jellyport-1.key'), 'utf8')).toBe(key);
    expect(originals()).toEqual(before);
  });

  it('by a killed process leaves nothing that the next start does not put right', async () => {
    const root = folder;
    // Also when this test fails: `folder` moves below, and the end of the test removes `folder`.
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const script = `
      import { openDataFolder } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../server/db/open.ts')).href)};
      const step = Number(process.env.STEP);
      await openDataFolder({ data_dir: process.env.FOLDER, observe_only: false },
        { after: (at) => { if (at === step) process.kill(process.pid, 'SIGKILL'); } });
      console.log('not stopped');`;
    const kill = (step: number) =>
      new Promise<string>((resolve) => {
        const environment = { ...process.env, STEP: String(step), FOLDER: join(root, `${step}`) };
        execFile(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', script],
          { env: environment, cwd: join(import.meta.dirname, '..') },
          (error, output) => resolve(`${error?.signal ?? 'none'}${output}`),
        );
      });
    const manifests = STEPS.map((step) => materializeOldVolume('full', join(root, `${step}`)));
    const before = STEPS.map((step) => {
      folder = join(root, `${step}`);
      return originals();
    });
    expect(await Promise.all(STEPS.map(kill))).toEqual(STEPS.map(() => 'SIGKILL'));
    for (const [index, step] of STEPS.entries()) {
      folder = join(root, `${step}`);
      expect(originals()).toEqual(before[index]);
      expect(existsSync(join(folder, 'jellyport-1.db'))).toBe(step === 9);
      const left = ours().some((name) => name.startsWith('jellyport-1.tmp-'));
      expect(left).toBe(step >= 4 && step <= 8);
      expect(allSettings(await start())).toEqual(expected(manifests[index]!));
      expect(originals()).toEqual(before[index]);
      expect(ours().filter((name) => !/-(wal|shm)$/.test(name))).toEqual([
        'jellyport-1.db',
        'jellyport-1.key',
        'jellyport-1.lock',
      ]);
    }
    folder = root;
  }, 60_000);

  it('removes the copy of the old database when nothing went wrong too', async () => {
    materializeOldVolume('full', folder);
    const seen: string[][] = [];
    await start({ after: () => seen.push(ours()) });
    const copies = seen.map((names) => names.filter((name) => name.includes('.tmp-')).length);
    expect(copies).toEqual([0, 0, 0, 1, 1, 1, 1, 1, 0]);
  });

  it('keeps every copy private while it is there', async () => {
    materializeOldVolume('full', folder);
    for (const name of readdirSync(folder)) chmodSync(join(folder, name), 0o644);
    await start({
      after: (step) => {
        if (step !== 6) return;
        const copies = join(
          folder,
          ours().find((name) => name.includes('.tmp-'))!,
        );
        expect(statSync(copies).mode & 0o777).toBe(0o700);
        expect(readdirSync(copies)).toContain('copy.db');
        for (const name of readdirSync(copies))
          expect(statSync(join(copies, name)).mode & 0o777).toBe(0o600);
        for (const name of ours().filter((ourName) => !ourName.includes('.tmp-')))
          expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);
      },
    });
  });
});

describe('a start that is refused', () => {
  it('needs space for the copy', async () => {
    materializeOldVolume('full', folder);
    const before = originals();
    const size = statSync(join(folder, 'jellyport.db')).size;
    await expect(start({ freeBytes: () => size })).rejects.toMatchObject({ code: 'no_space' });
    expect(originals()).toEqual(before);
    expect(existsSync(join(folder, 'jellyport-1.db'))).toBe(false);
    expect((await start()).setting('signin').state).toBe('configured');
  });

  it.each(['jellyport.db', 'jellyport.db-wal', 'secret.key'])(
    'stops if %s changes while the files are copied',
    async (name) => {
      materializeOldVolume('full', folder);
      const change = (step: FirstStartStep) => {
        if (step === 4) appendFileSync(join(folder, name), ' ');
      };
      await expect(start({ after: change })).rejects.toMatchObject({ code: 'files_changed' });
      expect(ours()).toEqual(['jellyport-1.key', 'jellyport-1.lock']);
    },
  );

  it('stops if a -wal appears while the files are copied', async () => {
    materializeOldVolume('full', folder);
    rmSync(join(folder, 'jellyport.db-wal'));
    const change = (step: FirstStartStep) => {
      if (step === 4) writeFileSync(join(folder, 'jellyport.db-wal'), '');
    };
    await expect(start({ after: change })).rejects.toMatchObject({ code: 'files_changed' });
  });

  it('takes a failed read for a failed read, and not for a damaged old database', async () => {
    const manifest = materializeOldVolume('full', folder);
    const before = originals();
    // Somebody holds the copy, so reading it fails although nothing is wrong with the data.
    let holder: DatabaseSync | undefined;
    const hold = (step: FirstStartStep) => {
      if (step !== 5) return;
      const copies = ours().find((name) => name.includes('.tmp-'))!;
      holder = new DatabaseSync(join(folder, copies, 'copy.db'));
      holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE held (a)');
    };
    await expect(start({ after: hold }).finally(() => holder?.close())).rejects.toMatchObject({
      code: 'ERR_SQLITE_ERROR',
    });
    expect(ours()).toEqual(['jellyport-1.key', 'jellyport-1.lock']);
    expect(allSettings(await start())).toEqual(expected(manifest));
    expect(originals()).toEqual(before);
  });

  it('never replaces a database that appeared meanwhile', async () => {
    const appear = (step: FirstStartStep) => {
      if (step === 2) writeFileSync(join(folder, 'jellyport-1.db'), 'somebody else');
    };
    await expect(start({ after: appear })).rejects.toMatchObject({ code: 'files_changed' });
    expect(readFileSync(join(folder, 'jellyport-1.db'), 'utf8')).toBe('somebody else');
  });

  it('needs a data folder', async () => {
    await expect(openRecords({ data_dir: ' ', observe_only: false })).rejects.toMatchObject({
      code: 'data_dir_missing',
    });
  });
});

it('does not play the journal of a lost database into the new one', async () => {
  const first = await start();
  first.change((records) => records.addPerson('Somebody', null));
  // As after a killed process: the change is only in the -wal. Then the database is lost.
  const journal = readFileSync(join(folder, 'jellyport-1.db-wal'));
  first.close();
  rmSync(join(folder, 'jellyport-1.db'));
  writeFileSync(join(folder, 'jellyport-1.db-wal'), journal);
  const second = await start();
  expect(second.view().people).toEqual([]);
  expect(readFileSync(join(folder, 'jellyport-1.db-wal.unused'))).toEqual(journal);
});
