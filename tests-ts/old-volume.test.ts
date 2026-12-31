import { execFileSync } from 'node:child_process';
import { createDecipheriv, createHash, createHmac } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  automaticSwitches,
  createOutput,
  differences,
  inspect,
  safeOutput,
} from '../scripts/make-old-volume.js';
import {
  materializeOldVolume,
  VARIANTS,
  VOLUME_FILES,
  type OldVolumeFile,
} from './fixtures/old-volume/index.js';

let root: string;
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'jellyport-old-volume-test-'))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A second reading of the Fernet format, so that the old cipher is not needed to check it. */
function decryptWith(encodedKey: string) {
  const key = Buffer.from(encodedKey, 'base64url');
  return (value: Uint8Array) => {
    const token = Buffer.from(Buffer.from(value).toString('ascii'), 'base64url');
    const signature = createHmac('sha256', key.subarray(0, 16)).update(token.subarray(0, -32));
    expect(signature.digest().equals(token.subarray(-32))).toBe(true);
    const cipher = createDecipheriv('aes-128-cbc', key.subarray(16), token.subarray(9, 25));
    const text = Buffer.concat([cipher.update(token.subarray(25, -32)), cipher.final()]);
    return JSON.parse(text.toString('utf8'));
  };
}
function copy(volume: string, name: string, files: readonly OldVolumeFile[]) {
  const directory = join(root, name);
  mkdirSync(directory);
  for (const file of files) copyFileSync(join(volume, file), join(directory, file));
  return directory;
}

describe.each(VARIANTS)('the %s volume', (variant) => {
  it('rebuilds byte for byte with private file modes', () => {
    const volume = join(root, 'volume');
    const manifest = materializeOldVolume(variant, volume);
    expect(manifest.variant).toBe(variant);
    expect(readdirSync(volume).sort()).toEqual([...VOLUME_FILES]);
    for (const name of VOLUME_FILES) {
      const data = readFileSync(join(volume, name));
      const sha256 = createHash('sha256').update(data).digest('hex');
      expect({ bytes: data.length, sha256 }).toEqual(manifest.files[name]);
      expect(statSync(join(volume, name)).mode & 0o777).toBe(0o600);
    }
  });

  it('holds the recorded values, and older ones when the -wal is ignored', () => {
    const volume = join(root, 'volume');
    const manifest = materializeOldVolume(variant, volume);
    const decrypt = decryptWith(readFileSync(join(volume, 'secret.key'), 'utf8'));

    const whole = inspect(copy(volume, 'whole', ['jellyport.db', 'jellyport.db-wal']), decrypt);
    expect(whole.tables).toEqual(manifest.tables);
    expect(whole.user_version).toBe(manifest.user_version);
    expect(whole.carried).toEqual(manifest.carried);
    expect(whole.auth).toEqual(manifest.auth_state);
    expect(whole.identities).toEqual(manifest.identity_rows);
    expect(automaticSwitches(whole)).toEqual(manifest.not_carried.automatic_switches);
    // The -shm of a killed process adds nothing and does no harm.
    expect(inspect(copy(volume, 'with-shm', VOLUME_FILES), decrypt)).toEqual(whole);

    const older = inspect(copy(volume, 'older', ['jellyport.db']), decrypt);
    expect(older.tables).toEqual(manifest.without_wal.tables);
    expect(older.carried).toEqual(manifest.without_wal.carried);
    expect(differences(whole.carried, older.carried)).toEqual(manifest.without_wal.differs);
    expect(manifest.without_wal.differs).not.toEqual([]);
  });
});

it('has an Emby address without a key or a server ID', () => {
  const manifest = materializeOldVolume('emby-address-only', join(root, 'volume'));
  expect(manifest.carried.emby).toEqual({
    address: expect.stringMatching(/^http:/),
    api_key: '',
    server_id: null,
  });
  expect(Object.keys(manifest.identity_rows)).toEqual(['jellyfin']);
});

it('has a sign-in reset to another address than the one in the settings', () => {
  const { carried } = materializeOldVolume('signin-reset-moved', join(root, 'volume'));
  expect(carried.sign_in).toBe('pending');
  expect(carried.jellyfin!.settings_address).toBe('http://jellyfin.old-volume.test:8096');
  expect(carried.jellyfin!.sign_in_address).toBe('http://jellyfin-moved.old-volume.test:8096');
  const plain = materializeOldVolume('signin-reset', join(root, 'plain')).carried.jellyfin!;
  expect(plain.sign_in_address).toBe(plain.settings_address);
});

it('gives every Discord server, application, role, user, channel and message its own past ID', () => {
  const volume = join(root, 'volume');
  const { carried } = materializeOldVolume('full', volume);
  const decrypt = decryptWith(readFileSync(join(volume, 'secret.key'), 'utf8'));
  const db = new DatabaseSync(join(volume, 'jellyport.db'));
  const message = db.prepare('SELECT encrypted FROM bot_message_history').get()!;
  const sent = decrypt(message.encrypted as Uint8Array);
  const link = db.prepare('SELECT discord_user_id FROM links').get()!;
  db.close();
  expect(link.discord_user_id).toBe(sent.recipient_id);
  const ids: string[] = [
    carried.discord!.server_id,
    carried.discord!.application_id,
    ...carried.roles!.plans.map((plan) => plan.role_id),
    carried.roles!.verified_role_id,
    carried.roles!.tos_role_id,
    sent.recipient_id,
    sent.channel_id,
    sent.message_id,
  ];
  expect(new Set(ids).size).toBe(10);
  for (const id of ids) {
    expect(BigInt(id)).toBeLessThan(2n ** 63n);
    const created = new Date(Number(BigInt(id) >> 22n) + 1_420_070_400_000);
    expect(created.getUTCFullYear()).toBe(2024);
  }
});

it('leaves work running and waiting in the full volume, as a killed process does', () => {
  const volume = join(root, 'volume');
  materializeOldVolume('full', volume);
  const db = new DatabaseSync(join(volume, 'jellyport.db'));
  try {
    const states = db
      .prepare("SELECT json_extract(payload,'$.status') AS status FROM jobs ORDER BY status")
      .all()
      .map((row) => row.status);
    expect(states).toEqual(['completed', 'queued', 'running']);
  } finally {
    db.close();
  }
});

it('refuses to write over anything', () => {
  writeFileSync(join(root, 'kept'), 'kept');
  expect(() => materializeOldVolume('fresh', root)).toThrow('empty folder');
  expect(readdirSync(root)).toEqual(['kept']);
});

describe('the generator', () => {
  const temporaryFolders: string[] = [];
  const checkout = '/nowhere/in/particular';

  it('refuses a folder that holds a jellyport.db, whatever it is called', () => {
    for (const name of ['data', 'jellyport-files']) {
      const folder = join(root, name);
      mkdirSync(join(folder, 'inner'), { recursive: true });
      writeFileSync(join(folder, 'jellyport.db'), '');
      for (const path of [folder, join(folder, 'inner'), join(folder, 'new', 'deeper')])
        expect(() => safeOutput(path), path).toThrow('in or under a folder that holds');
    }
    expect(() => safeOutput(root)).toThrow('new or empty');
  });

  it('refuses a data folder reached through a link', () => {
    mkdirSync(join(root, 'real', 'inner'), { recursive: true });
    writeFileSync(join(root, 'real', 'jellyport.db'), '');
    mkdirSync(join(root, 'site'));
    symlinkSync(join(root, 'real'), join(root, 'site', 'data'));
    symlinkSync(join(root, 'real', 'inner'), join(root, 'elsewhere'));
    for (const path of ['site/data/new', 'site/data', 'elsewhere/new'])
      expect(() => safeOutput(join(root, path)), path).toThrow('in or under a folder that holds');
    // The database may also be visible only on the path as written.
    writeFileSync(join(root, 'site', 'jellyport.db'), '');
    mkdirSync(join(root, 'empty'));
    symlinkSync(join(root, 'empty'), join(root, 'site', 'out'));
    expect(() => safeOutput(join(root, 'site', 'out'))).toThrow('in or under a folder that holds');
  });

  it('refuses a git tree unless it is in a temporary folder', () => {
    mkdirSync(join(root, 'tree', '.git'), { recursive: true });
    const path = join(root, 'tree', 'new', 'volume');
    expect(() => safeOutput(path, { temporaryFolders, checkout })).toThrow('git working tree');
    expect(safeOutput(path, { temporaryFolders: [root], checkout })).toMatch(/new\/volume$/);
  });

  it('is not misled by a temporary folder above its own checkout', () => {
    mkdirSync(join(root, 'tree', '.git'), { recursive: true });
    const path = join(root, 'tree', 'new');
    const above = { temporaryFolders: [root], checkout: join(root, 'tree') };
    expect(() => safeOutput(path, above)).toThrow('git working tree');
  });

  it('takes back what it made, so that a failed run can be repeated', () => {
    const path = join(root, 'new', 'deeper');
    const output = createOutput(path);
    writeFileSync(join(output.folder('fresh'), 'manifest.json'), '{}');
    expect(() => createOutput(path)).toThrow('new or empty');
    output.discard();
    expect(readdirSync(root)).toEqual([]);

    mkdirSync(path, { recursive: true });
    const existing = createOutput(path);
    existing.folder('fresh');
    writeFileSync(join(path, 'kept'), 'somebody else');
    existing.discard();
    expect(readdirSync(path)).toEqual(['kept']);
    writeFileSync(join(root, 'file'), '');
    expect(() => createOutput(join(root, 'file'))).toThrow('not a folder');
  });

  it('refuses and records every way out of the process that runs the old application', () => {
    // Loopback only, also for the name server, in case a guard is missing.
    const attempts = [
      ['connect 127.0.0.2', "fetch('http://127.0.0.2:9999/')"],
      ['listen undefined', 'net.createServer().listen(0)'],
      ['datagram', "dgram.createSocket('udp4').send('x', 9999, '127.0.0.2')"],
      ['dns.lookup old-volume.test', "dns.lookup('old-volume.test', () => {})"],
      ['dns.promises.lookup old-volume.test', "dns.promises.lookup('old-volume.test')"],
      ['dns.resolve4', "dns.resolve4('old-volume.test', () => {})"],
      ['dns.reverse', "dns.reverse('127.0.0.2', () => {})"],
      ['dns.promises.resolve', "dns.promises.resolve('old-volume.test')"],
      ['dns.Resolver.resolve4', "new dns.Resolver().resolve4('old-volume.test', () => {})"],
      [
        'dns.promises.Resolver.resolveTxt',
        "new dns.promises.Resolver().resolveTxt('old-volume.test')",
      ],
      ['child_process.spawn', "processes.spawn('true')"],
      ['child_process.fork', "processes.fork('none.js')"],
      ['child_process.exec', "processes.exec('true')"],
      ['child_process.execFile', "processes.execFile('true')"],
      ['child_process.spawnSync', "processes.spawnSync('true')"],
      ['child_process.execSync', "processes.execSync('true')"],
      ['child_process.execFileSync', "processes.execFileSync('true')"],
      ['ChildProcess.spawn', "earlier('true')"],
      ['Worker', "new threads.Worker('', { eval: true })"],
      ['Worker', "new threads.Worker.prototype.constructor('', { eval: true })"],
      // The one worker that is allowed, but told to load something else first.
      [
        'Worker',
        "new threads.Worker(compiler, { execArgv: ['--import', 'data:text/javascript,'] })",
      ],
      ['Worker', 'new threads.Worker(compiler, { execArgv: [], env: {} })'],
      // Node prefers the port, and takes a missing one to mean any port.
      ['listen 127.0.0.2', "net.createServer().listen({ path: '/x', port: 0, host: '127.0.0.2' })"],
      [
        'listen 127.0.0.2',
        "net.createServer().listen({ path: '/x', port: undefined, host: '127.0.0.2' })",
      ],
    ];
    const code = `
      import { createRequire } from 'node:module';
      import dgram from 'node:dgram';
      import dns from 'node:dns';
      import net from 'node:net';
      import processes from 'node:child_process';
      import threads from 'node:worker_threads';
      import { guardProcess, refused } from './scripts/make-old-volume.ts';
      const earlier = processes.spawn;
      const compiler = createRequire(import.meta.resolve('tsx')).resolve('esbuild');
      dns.setServers(['127.0.0.1:1']);
      dns.promises.setServers(['127.0.0.1:1']);
      guardProcess();
      const passed = [];
      for (const [text, attempt] of [${attempts
        .map(([, attempt]) => `[${JSON.stringify(attempt)}, () => ${attempt}]`)
        .join(',')}]) {
        try { await attempt(); passed.push(text); } catch {}
      }
      console.log(JSON.stringify({ passed, refused }));
      process.exit();`;
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', code],
      { cwd: join(import.meta.dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(JSON.parse(output)).toEqual({ passed: [], refused: attempts.map(([name]) => name) });
  });
});
