/**
 * One Jellyport for each data folder, in the real image (`server/db/lock.ts`):
 * `node .github/scripts/one-process.mjs <image> <volume or folder> [user:group]`.
 */
import assert from 'node:assert/strict';
import {
  docker,
  isHealthy,
  mustBeHealthy,
  mustRun,
  onFolder,
  runInside,
  step,
  stop,
} from './containers.mjs';

const [image, where, user] = process.argv.slice(2);
assert(image && where, 'Name an image, and a volume or a folder.');
const containers = onFolder(image, where, user);
const [a, b] = ['jellyport-one-a', 'jellyport-one-b'];
const RESET = ['node', 'dist/server/reset-auth.js'];

/** The sentence as the image has it, and not the one for a failure that is not known. */
function sentence() {
  const print = `
    import { startupFailureDetail } from '/app/dist/server/startup.js';
    for (const code of ['already_running', 'no_such_code'])
      console.log(startupFailureDetail({ code }));`;
  const { code, said, out } = containers.run('node', '--input-type=module', '-e', print);
  assert.equal(code, 0, said);
  const [running, unknown] = out.split('\n');
  assert(running && running !== unknown, 'The image must have a sentence for already_running.');
  return running;
}

/** Only looked at: `stat` opens nothing, and closing the file would free the lock. */
function mustBeEmpty() {
  const { said, out } = containers.run('stat', '-c', '%s %a', '/data/jellyport-1.lock');
  assert.equal(
    out,
    '0 600',
    `The lock file must have 0 bytes and the mode 600. stat said: ${said}`,
  );
}

/**
 * Runs where no byte can be written to any file (`ulimit -f 0`), and proves that first. The app
 * holds the lock by a write that it never commits, so it must not notice.
 */
const WITHOUT_WRITING = `
  import { rmSync, writeFileSync } from 'node:fs';
  import { takeLock } from '/app/dist/server/db/lock.js';
  let refused = 'nothing';
  try {
    writeFileSync('/data/one-byte', 'x');
  } catch (error) {
    refused = error.code;
  } finally {
    rmSync('/data/one-byte', { force: true });
  }
  if (refused !== 'EFBIG') throw new Error('The control must fail with EFBIG. It met ' + refused);
  for (let time = 0; time < 2; time++) takeLock('/data/jellyport-1.lock').close();
  console.log('taken and freed twice');`;

try {
  const ALREADY_RUNNING = step('the image has the sentence', sentence);
  const mustBeRefused = ({ code, said }) => {
    assert.equal(code, 1, `It must end with code 1. It ended with ${code} and said:\n${said}`);
    assert(said.includes(ALREADY_RUNNING), `It must say why. It said:\n${said}`);
  };

  step('a starts', () => {
    containers.start(a);
    mustBeHealthy(a);
    mustBeEmpty();
  });
  step('each file is private to its user', () => runInside(a, 'private-files.mjs'));
  step('b on the same folder ends with code 1 and says why, and a goes on', () => {
    mustBeRefused(containers.run());
    mustBeHealthy(a);
    mustBeEmpty();
  });

  let [holder, other] = [a, b];
  for (let round = 1; round <= 5; round++) {
    const tries = step(`round ${round}: ${holder} is killed, and ${other} gets in`, () => {
      mustRun(['kill', holder]);
      for (let attempt = 1; ; attempt++) {
        containers.start(other);
        if (isHealthy(other)) return attempt;
        // Being too early is the one reason that is allowed, and only once.
        const code = Number(mustRun(['wait', other]));
        mustBeRefused({ code, said: docker(['logs', other]).said });
        assert(attempt < 2, `${other} must get in at its second try.`);
      }
    });
    console.log(`        at try ${tries}`);
    mustBeEmpty();
    [holder, other] = [other, holder];
  }

  step('reset-auth beside the running app ends with code 1 and says why', () => {
    mustBeRefused(docker(['exec', holder, ...RESET]));
    mustBeRefused(containers.run(...RESET));
    mustBeHealthy(holder);
    mustBeEmpty();
  });
  step('reset-auth after the app was stopped ends with code 0', () => {
    stop(holder);
    mustBeEmpty();
    const { code, said } = containers.run(...RESET);
    assert.equal(code, 0, said);
    mustBeEmpty();
  });
  step('the lock is taken and freed where nothing can be written', () => {
    const shell = 'ulimit -f 0 && exec node --input-type=module -e "$1"';
    const { code, said } = containers.run('sh', '-c', shell, 'sh', WITHOUT_WRITING);
    assert.equal(code, 0, said);
    mustBeEmpty();
  });
} catch (error) {
  containers.logs();
  throw error;
} finally {
  containers.remove();
}
