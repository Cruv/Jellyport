/**
 * Runs inside a container beside the app. Whatever is in the data folder must be private to the
 * user of the container, and the app's own files must be there. Files are only looked at and never
 * opened, because opening and closing the lock file would free it.
 */
import assert from 'node:assert/strict';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const FOLDER = '/data';
const seen = new Map();
for (const name of readdirSync(FOLDER, { recursive: true })) {
  const file = lstatSync(join(FOLDER, name), { throwIfNoEntry: false });
  if (!file) continue; // An unfinished file that has just been given its name.
  seen.set(name, file);
  const [kind, mode] = file.isDirectory() ? ['folder', '700'] : ['file', '600'];
  assert(file.isDirectory() || file.isFile(), `${name} must be a file or a folder.`);
  assert.equal((file.mode & 0o777).toString(8), mode, `The mode of the ${kind} ${name}`);
  assert.equal(file.uid, process.getuid(), `The user of ${name}`);
  assert.equal(file.gid, process.getgid(), `The group of ${name}`);
}
for (const name of ['jellyport-1.db', 'jellyport-1.key', 'jellyport-1.lock'])
  assert(seen.has(name), `${name} must be there.`);
assert.equal(seen.get('jellyport-1.lock').size, 0, 'The lock file must have 0 bytes.');
console.log(`Private to ${process.getuid()}: ${[...seen.keys()].sort().join(' ')}`);
