/** What the checks of the image share. They run on the GitHub machine and need only Node and Docker. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** As in `compose.yaml`: no rights, nothing to write to but the data folder and a small `/tmp`. */
const HARDENED = [
  ...['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--read-only'],
  ...['--tmpfs', '/tmp:rw,noexec,nosuid,size=16m', '--pids-limit', '128'],
];

export function docker(args, { input, seconds = 60 } = {}) {
  const ran = spawnSync('docker', args, { encoding: 'utf8', input, timeout: seconds * 1000 });
  const what = `docker ${args.slice(0, 3).join(' ')} ...`;
  if (ran.error?.code === 'ETIMEDOUT') assert.fail(`${what} did not end within ${seconds} s.`);
  if (ran.error) throw ran.error;
  return { code: ran.status, said: ran.stdout + ran.stderr, out: ran.stdout.trim() };
}
/** For a command that has to work. */
export function mustRun(args, options) {
  const { code, said, out } = docker(args, options);
  assert.equal(code, 0, `docker ${args[0]} ended with code ${code}:\n${said}`);
  return out;
}

/** Runs one step, and prints its name with the time it took, or that it was this one that failed. */
export function step(name, check) {
  const began = performance.now();
  try {
    const result = check();
    console.log(`ok      ${name} (${((performance.now() - began) / 1000).toFixed(1)} s)`);
    return result;
  } catch (error) {
    console.log(`FAILED  ${name}`);
    throw error;
  }
}

/**
 * Containers of one image on one data folder. All have the network `none`: whoever wants something
 * of the app asks from inside. `where` is a folder or the name of a volume, and `user` is null for
 * the user of the image.
 */
export function onFolder(image, where, user = null) {
  const names = new Set();
  const settings = [
    ...['--network', 'none', ...HARDENED],
    ...(user ? ['--user', user] : []),
    ...['-v', `${where}:/data`, image],
  ];
  return {
    /** Starts the app and does not wait for it. A container of that name goes away first. */
    start(name) {
      names.add(name);
      docker(['rm', '--force', name]);
      mustRun(['run', '-d', '--name', name, ...settings]);
    },
    /** Runs a command, or without one the app, in a container of its own until it ends. */
    run: (...command) => docker(['run', '--rm', ...settings, ...command]),
    logs() {
      for (const name of names) console.log(`--- log of ${name}\n${docker(['logs', name]).said}`);
    },
    remove() {
      for (const name of names) docker(['rm', '--force', name]);
    },
  };
}

const UNTIL_HEALTHY = `
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const signal = AbortSignal.timeout(1000);
      if ((await fetch('http://127.0.0.1:8000/health', { signal })).ok) process.exit(0);
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  process.exit(1);`;
/** Asks from inside. False if the app ends before it answers, or does not answer for 20 seconds. */
export const isHealthy = (name) =>
  docker(['exec', name, 'node', '--input-type=module', '-e', UNTIL_HEALTHY]).code === 0;
export const mustBeHealthy = (name) => assert(isHealthy(name), `${name} must be healthy.`);

/** `docker stop` as Compose does it here, and the app must have ended by itself. */
export function stop(name) {
  mustRun(['stop', '-t', '35', name]);
  const code = mustRun(['inspect', '--format', '{{.State.ExitCode}}', name]);
  assert.equal(code, '0', `${name} must end with code 0 when it is stopped.`);
}

/** Runs a script of this folder in a running container and prints what it says. */
export function runInside(name, script) {
  const input = readFileSync(new URL(script, import.meta.url), 'utf8');
  console.log(mustRun(['exec', '-i', name, 'node', '--input-type=module'], { input }));
}
