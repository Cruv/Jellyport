/**
 * A start on a data folder that Jellyport 0.45.0 wrote (`tests-ts/fixtures/old-volume/`, invented):
 *   node .github/scripts/old-data-folder.mjs write <folder>
 *   node .github/scripts/old-data-folder.mjs check <image> <folder> <user:group>
 * The folder names servers, so the container has no network and is asked from inside.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mustBeHealthy, mustRun, onFolder, runInside, step, stop } from './containers.mjs';

const VARIANT = 'full';
const FIXTURES = new URL('../../tests-ts/fixtures/old-volume/', import.meta.url);
const NAME = 'jellyport-old-ci';

/** The size and the hash of each of these files, and the names of everything in the folder. */
const LOOK = `
  import { createHash } from 'node:crypto';
  import { readdirSync, readFileSync } from 'node:fs';
  const files = {};
  for (const name of process.argv.slice(1)) {
    const content = readFileSync('/data/' + name);
    const sha256 = createHash('sha256').update(content).digest('hex');
    files[name] = { bytes: content.length, sha256 };
  }
  console.log(JSON.stringify({ files, names: readdirSync('/data') }));`;
const SESSION = `
  const { demo, setup } = await (await fetch('http://127.0.0.1:8000/api/session')).json();
  console.log(JSON.stringify({ demo, setup }));`;
const script = (text, ...args) => ['node', '--input-type=module', '-e', text, ...args];

function check(image, folder, user) {
  const { files } = JSON.parse(readFileSync(new URL(`${VARIANT}/manifest.json`, FIXTURES), 'utf8'));
  const container = onFolder(image, folder, user);
  const mustBeAsBefore = (looked) => {
    const found = JSON.parse(looked);
    // Names, sizes and hashes only: nothing of what is in the files is printed.
    assert.deepEqual(found.files, files, 'Every file of 0.45.0 must be as it was.');
    for (const name of ['jellyport-1.db', 'jellyport-1.key', 'jellyport-1.lock'])
      assert(found.names.includes(name), `${name} must be there.`);
  };
  const inside = (...command) => mustRun(['exec', NAME, ...command]);
  const mustRunWell = () => {
    mustBeHealthy(NAME);
    // The sign-in was carried over: on a folder without one the setup is needed.
    const session = JSON.parse(inside(...script(SESSION)));
    assert.deepEqual(session, { demo: false, setup: 'done' }, 'The old sign-in must be known.');
    mustBeAsBefore(inside(...script(LOOK, ...Object.keys(files))));
  };
  const mustStopWell = () => {
    stop(NAME);
    const { code, said, out } = container.run(...script(LOOK, ...Object.keys(files)));
    assert.equal(code, 0, said);
    mustBeAsBefore(out);
  };

  try {
    step('the first start is healthy, and the old files are as they were', () => {
      container.start(NAME);
      mustRunWell();
    });
    step('each file is private to its user', () => runInside(NAME, 'private-files.mjs'));
    step('it stops, and the old files are as they were', mustStopWell);
    step('the same container starts again and is healthy', () => {
      mustRun(['start', NAME]);
      mustRunWell();
    });
    step('it stops again, and the old files are as they were', mustStopWell);
  } catch (error) {
    container.logs();
    throw error;
  } finally {
    container.remove();
  }
}

const [what, ...given] = process.argv.slice(2);
if (what === 'write' && given.length === 1) {
  // TypeScript without a build: Node takes the types out by itself.
  const { materializeOldVolume } = await import(new URL('index.ts', FIXTURES).href);
  materializeOldVolume(VARIANT, given[0]);
} else if (what === 'check' && given.length === 3) check(...given);
else assert.fail('Say write <folder>, or check <image> <folder> <user:group>.');
