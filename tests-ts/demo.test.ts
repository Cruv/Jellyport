import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CopySource, FileId } from '../server/contracts.js';
import { SecretCipher } from '../server/crypto.js';
import { claimDemoFolder, DemoServers, refuseDemoData } from '../server/demo.js';
import type { ServerId } from '../server/http/answers.js';
import { nameKey } from '../server/identity.js';
import type { MediaAPI } from '../server/media.js';
import { statePlan } from '../server/migration.js';
import { materializeOldVolume } from './fixtures/old-volume/index.js';
import { startWorld } from './fixtures/world.js';

let root: string;
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'jellyport-demo-test-'))));
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
/** Every file with what is in it. */
const contents = (folder: string) =>
  Object.fromEntries(
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((name) => [name, createHash('sha256').update(readFileSync(name)).digest('hex')]),
  );
/**
 * Stands for `server/db/` (1.1): makes the key and the database if they are not there, with the row
 * `first_start` that decision C puts into every database, and names and values around it.
 */
function openRecords(folder: string, options: { stop?: boolean } = {}) {
  const [key, path] = ['jellyport-1.key', 'jellyport-1.db'].map((name) => join(folder, name));
  if (!existsSync(key!)) writeFileSync(key!, randomBytes(32).toString('base64url'));
  const cipher = new SecretCipher(readFileSync(key!, 'utf8'));
  const database = new DatabaseSync(path!);
  database.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, encrypted BLOB NOT NULL, note TEXT)`);
  const add = database.prepare('INSERT OR IGNORE INTO settings VALUES (?,?,?)');
  for (const [name, value] of [
    ['first_start', { name: 'first_start', value: { at: '2026-12-01T00:00:00Z' } }],
    ['folders', { name: 'folders', value: 'x'.repeat(9000) }], // Longer than a page.
    ['signin', 'pending'],
  ] as const)
    add.run(name, cipher.encrypt(value), 'letters_that_could_be_a_part_of_it');
  // A program that is killed leaves everything in the file beside the database.
  if (options.stop === false) {
    const copies = ['', '-wal'].map((end) => [path! + end, readFileSync(path! + end)] as const);
    database.close();
    for (const [file, bytes] of copies) writeFileSync(file, bytes);
  } else database.close();
}
const refused = expect.objectContaining({ code: 'demo_folder_refused' });
function refusal(folder: string): unknown {
  try {
    claimDemoFolder(folder);
  } catch (error) {
    return error;
  }
  return null;
}
/** Refused, and not one byte is different. */
function expectRefused(folder: string) {
  const before = contents(folder);
  expect(refusal(folder)).toEqual(refused);
  expect(contents(folder)).toEqual(before);
}

describe('the folder of a demo', () => {
  it('may be empty or new, and is opened again after a restart', () => {
    const folder = join(root, 'demo');
    for (let start = 0; start < 3; start++) {
      const claim = claimDemoFolder(folder);
      openRecords(folder);
      claim.seal();
    }
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(join(folder, 'jellyport-demo')).mode & 0o777).toBe(0o600);
    // Something else that lies there is no database.
    const other = join(root, 'other');
    mkdirSync(join(other, 'lost+found'), { recursive: true });
    expect(refusal(other)).toBeNull();
  });

  it('never is one with the old database', () => {
    const folder = join(root, 'old');
    materializeOldVolume('full', folder);
    expectRefused(folder);
    // Not even one file of it, whatever else is there.
    const names = ['jellyport.db', 'jellyport.db-wal', 'secret.key', 'Jellyport.DB'];
    for (const [index, name] of names.entries()) {
      const part = join(root, 'part ' + index);
      const claim = claimDemoFolder(part);
      openRecords(part);
      claim.seal();
      writeFileSync(join(part, name), 'x');
      expectRefused(part);
    }
  });

  it('never is one with a new database that is not its own', () => {
    const real = join(root, 'real');
    mkdirSync(real);
    openRecords(real);
    expectRefused(real);
    for (const name of ['jellyport-1.db', 'jellyport-1.key', 'jellyport-1.db.new']) {
      const part = join(root, 'part ' + name);
      mkdirSync(part);
      writeFileSync(join(part, name), 'x');
      expectRefused(part);
    }
  });

  it('never is one with the copies of a real database, or one under another name', () => {
    const copy = join(root, 'copy');
    mkdirSync(join(copy, 'backups'), { recursive: true });
    expect(refusal(copy)).toBeNull(); // Nothing in it yet.
    writeFileSync(join(copy, 'backups/jellyport-1-2026-12-29.db'), 'x');
    expectRefused(copy);
    const names = ['old-jellyport-1.db', 'anything.DB', 'other.db-wal', 'jellyport-2.key'];
    for (const [index, name] of names.entries()) {
      const part = join(root, 'part ' + index);
      mkdirSync(part);
      writeFileSync(join(part, name), 'x');
      expectRefused(part);
    }
    // A demo has copies of its own, but no other database beside its own.
    const demo = join(root, 'demo');
    const claim = claimDemoFolder(demo);
    openRecords(demo);
    claim.seal();
    mkdirSync(join(demo, 'backups'));
    writeFileSync(join(demo, 'backups/jellyport-1-2026-12-29.db'), 'x');
    writeFileSync(join(demo, 'jellyport-1.db.version-1'), 'x');
    expect(refusal(demo)).toBeNull();
    writeFileSync(join(demo, 'jellyport-2.db'), 'x');
    expectRefused(demo);
  });

  it('never is one in which the database was replaced and the key was left', () => {
    const real = join(root, 'real');
    mkdirSync(real);
    openRecords(real);
    const folder = join(root, 'demo');
    const database = join(folder, 'jellyport-1.db');
    const demo = (options?: { stop: boolean }) => {
      rmSync(folder, { recursive: true, force: true });
      const claim = claimDemoFolder(folder);
      openRecords(folder, options);
      claim.seal();
      expect(refusal(folder)).toBeNull();
    };
    demo();
    writeFileSync(database, readFileSync(join(real, 'jellyport-1.db'))); // The same file, refilled.
    expectRefused(folder);
    demo();
    writeFileSync(database, 'not a database');
    expectRefused(folder);
    demo();
    rmSync(database);
    symlinkSync(join(real, 'jellyport-1.db'), database);
    expectRefused(folder);
    // A demo that was killed is opened again; the file beside its database does not vouch for another.
    demo({ stop: false });
    writeFileSync(database, readFileSync(join(real, 'jellyport-1.db')));
    expectRefused(folder);
    // Without a database there is nothing to lose: the records make a new one with the key.
    demo();
    rmSync(database);
    expect(refusal(folder)).toBeNull();
  });

  it('is no longer one after real files were put there, and is refused by a real start', () => {
    const folder = join(root, 'demo');
    const demo = () => {
      rmSync(folder, { recursive: true, force: true });
      const claim = claimDemoFolder(folder);
      openRecords(folder);
      claim.seal();
    };
    demo();
    writeFileSync(join(folder, 'jellyport-1.key'), randomBytes(32));
    expectRefused(folder);
    // A start that is no demo refuses the folder and leaves it the demo's.
    demo();
    const found = expect.objectContaining({ code: 'demo_data_found' });
    expect(() => refuseDemoData(folder)).toThrow(found);
    expect(refusal(folder)).toBeNull();
    // Somebody who takes the mark away by hand has made it a real one.
    rmSync(join(folder, 'jellyport-demo'));
    refuseDemoData(folder);
    expectRefused(folder);
    // A mark that leads elsewhere is no mark for a demo, and still one for a real start.
    demo();
    const mark = join(folder, 'jellyport-demo');
    writeFileSync(join(root, 'elsewhere'), readFileSync(mark));
    rmSync(mark);
    symlinkSync(join(root, 'elsewhere'), mark);
    expectRefused(folder);
    expect(() => refuseDemoData(folder)).toThrow(found);
    // A start that broke off before `seal` cannot be told from a real one, and is nobody's.
    rmSync(folder, { recursive: true });
    claimDemoFolder(folder);
    openRecords(folder);
    expectRefused(folder);
    expect(() => refuseDemoData(folder)).toThrow(found);
  });
});

/** The same questions and changes, with every answer or its status. */
async function walk(client: MediaAPI, demo: DemoServers) {
  const told: unknown[] = [];
  const tell = async (work: Promise<unknown>) =>
    told.push(
      await work.then(
        (value) => value ?? null,
        (error: { statusCode?: number }) => ({ failed: error.statusCode }),
      ),
    );
  const juniper = demo.jellyfin.get('juniper');
  const titles = demo.jellyfin.titles.slice(0, 12);
  await tell(client.systemInfo());
  await tell(client.libraryFolders!(AbortSignal.timeout(1000)));
  await tell(client.users());
  await tell(client.user('0'.repeat(32)));
  await tell(client.createUser('Juniper', 'x'));
  await tell(client.createUser('pepper_moth', 'a password'));
  const { id } = demo.jellyfin.get('pepper_moth');
  await tell(client.setPolicy(id, { ...juniper.policy, IsDisabled: true }));
  await tell(client.setConfiguration(id, { PlayDefaultAudioTrack: false }));
  await tell(client.setDisplayPreferences!(id, { CustomPrefs: { homesection0: 'resume' } }));
  await tell(client.displayPreferences!(id));
  await tell(client.user(id));
  await tell(client.verifyCreatedAccount!(demo.jellyfin.id, id, 'pepper_moth', 'a password'));
  await tell(client.setPolicy(id, juniper.policy));
  await tell(client.verifyCreatedAccount!(demo.jellyfin.id, id, 'pepper_moth', 'a password'));
  await tell(client.verifyCreatedAccount!(demo.jellyfin.id, id, 'pepper_moth', 'another'));
  await tell(client.updateUserData!(juniper.id, titles[1]!.Id, { IsFavorite: true }));
  await tell(client.userData!(juniper.id, titles[1]!.Id));
  await tell(client.destinationItems!(juniper.id, titles));
  await tell(client.migrationCapabilities!().then(({ userData }) => userData));
  await tell(client.createJellyfinBackup!().then((made) => made.database));
  await tell(client.jellyfinBackups!().then((made) => made.length));
  await tell(client.jellyfinBackupTasks!());
  return told;
}

describe('the pretend servers of the demo', () => {
  it('answer as the test world does over HTTP', async () => {
    const demo = new DemoServers({ people: 3, movies: 30, keys: { emby: 'e', jellyfin: 'j' } });
    const inside = await walk(demo.factory(demo.jellyfin.url, 'j', 'jellyfin'), demo);
    const world = await startWorld({ people: 3, movies: 30 });
    const { jellyfin } = world;
    const client = world.clientFactory(jellyfin.url, jellyfin.key, 'jellyfin');
    let outside: unknown[] = [];
    try {
      outside = await walk(client, { jellyfin: jellyfin.state } as DemoServers);
      await client.close();
    } finally {
      world.takeWrites();
      await world.close();
    }
    expect(inside).toEqual(outside);
    // The first make was refused, the second one answered with the account.
    expect(inside.slice(4, 6)).toMatchObject([{ failed: 400 }, { Name: 'pepper_moth' }]);
    expect(inside.slice(11, 15)).toEqual([{ failed: 403 }, null, true, { failed: 401 }]);
  });

  it('sign the demo administrator in without asking anybody', async () => {
    // Neither does what it is asked: a mistake here must not reach a network.
    const nothing = () => {
      throw new Error('The demo asked somebody.');
    };
    const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(nothing);
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(nothing);
    for (let start = 0; start < 2; start++) {
      const demo = new DemoServers();
      const { url, id } = demo.jellyfin;
      const signIn = (password: string) =>
        demo.authentication.authenticate(url, 'admin', password, id);
      const { accessToken, userId } = await signIn('demo-jellyport');
      await demo.authentication.validateSession(url, accessToken, id, userId);
      await demo.authentication.signOut(url, accessToken);
      await expect(signIn('wrong')).rejects.toMatchObject({ statusCode: 401 });
      await expect(
        demo.authentication.authenticate('http://jellyfin.example.test', 'admin', 'x'),
      ).rejects.toMatchObject({ statusCode: 502 });
      const client = demo.factory('http://jellyfin.example.test', demo.jellyfin.key);
      await expect(client.users()).rejects.toThrow('cannot be reached');
    }
    expect(connect).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
  });

  it('have somebody for each situation, always the same', () => {
    const demo = new DemoServers();
    const again = new DemoServers();
    expect([...demo.emby.accounts.keys()]).toEqual([...again.emby.accounts.keys()]);
    const names = demo.people.map((person) => person.username);
    expect(new Set(names.map(nameKey)).size).toBe(names.length);
    expect(names.length).toBeGreaterThan(50);
    for (const server of [demo.emby, demo.jellyfin]) {
      const accounts = [...server.accounts.values()];
      expect(new Set(accounts.map((account) => nameKey(account.name))).size).toBe(accounts.length);
      expect(accounts.filter((account) => account.policy.IsAdministrator)).toHaveLength(1);
      for (const id of server.accounts.keys()) expect(id).toMatch(/^[a-f0-9]{32}$/);
    }
    expect(demo.jellyfin.accounts.get(demo.template_id)?.name).toBe('Member template');
  });

  it('never use the ID of a deleted account again', () => {
    const { jellyfin } = new DemoServers({ people: 0 });
    const { id } = jellyfin.get('juniper');
    jellyfin.accounts.delete(id);
    expect(jellyfin.add({ name: 'juniper' }).id).not.toBe(id);
  });
});

describe('the saved history of the demo', () => {
  // Only this test may make such IDs: in the app they come from the backup classes and the gate.
  const ids = { history: 'history' as FileId, items: 'items' as FileId };
  const from = (demo: DemoServers, name: string) =>
    ({ server_id: demo.emby.id, account_id: demo.emby.get(name).id }) as unknown as CopySource;

  it('can be matched, and is that of the last night', () => {
    const demo = new DemoServers();
    const saved = demo.saved(ids);
    expect(saved.ready.history).toMatchObject({ ready: true, id: 'history' });
    expect(saved.ready.items).toMatchObject({ ready: true, id: 'items' });
    const history = saved.history(from(demo, 'bramble'))!;
    const { items } = saved.items(demo.jellyfin.id as ServerId<'jellyfin'>);
    const plan = statePlan(
      [...history.entries],
      [...items],
      { path_mappings: demo.folders.map((pair) => ({ ...pair })) },
      'played_favorites',
    );
    expect(plan.matches.length).toBeGreaterThan(130);
    expect([plan.unmatched.length, plan.ambiguous.length]).toEqual([1, 1]);
    expect(saved.history({ ...from(demo, 'bramble'), account_id: 'gone' as never })).toBeNull();
    expect(saved.history(from(demo, 'blank_page'))!.entries).toEqual([]);

    // Watched after the file was made: only in the next one.
    demo.emby.get('blank_page').marks.set('1', { Played: true });
    expect(demo.saved(ids).history(from(demo, 'blank_page'))!.entries).toEqual([]);
    demo.nextNight();
    const next = demo.saved(ids);
    expect(next.history(from(demo, 'blank_page'))!.entries).toHaveLength(1);
    expect(next.ready.known_history).toHaveLength(2);
    expect(next.ready.known_history[0]).toBe(
      saved.ready.history.ready && saved.ready.history.fingerprint,
    );
  });

  it('is never older than a day', () => {
    const demo = new DemoServers({ people: 0 });
    demo.nextNight(Date.now() - 25 * 3600_000);
    const { history } = demo.saved(ids).ready;
    expect(history.ready && Date.now() - Date.parse(history.made_at)).toBeLessThan(60_000);
  });
});
