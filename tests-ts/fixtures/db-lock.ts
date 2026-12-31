/**
 * A second process on a data folder, for the tests of the lock. Started with `node`, this file opens
 * and closes the records of a folder when it is told to.
 *
 * Nothing that is started here outlives the test run, also when that is killed. Vitest's worker
 * would go on with its tests, so it ends itself and what it started. If the worker is killed too, a
 * second process and a whole app end with their input, which the system ends; for a process that is
 * paused, and so cannot notice, a watcher does it. `stopAll` kills them all.
 *
 * `openBeside` is the one way to the records that passes the lock by, for the tests alone.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { Records } from '../../server/contracts.js';
import { SecretCipher } from '../../server/crypto.js';
import { dataFiles } from '../../server/db/files.js';
import { openDataFolder, type FirstStartStep } from '../../server/db/open.js';
import { SqliteRecords } from '../../server/db/records.js';
import { Vault } from '../../server/db/vault.js';

type Order =
  | {
      readonly do: 'open';
      readonly folder: string;
      readonly observe_only?: boolean;
      /** The first start stands still after this step, until `goOn`. */
      readonly stop_after?: FirstStartStep;
    }
  /** Starts the whole app as a demo or not, at this time, so that two can start together. */
  | { readonly do: 'app'; readonly folder: string; readonly demo: boolean; readonly at: number }
  | { readonly do: 'close' }
  /** Collects garbage, several times. */
  | { readonly do: 'collect' };

const running = new Set<ChildProcess>();

/** The channel to the test run ends when that is gone. Nobody waits for the other tests then. */
function runIsGone(): void {
  for (const child of running) child.kill('SIGKILL');
  // Vitest does not let a worker call `process.exit`.
  process.kill(process.pid, 'SIGKILL');
}

function keep(child: ChildProcess): void {
  running.add(child);
  child.once('exit', () => running.delete(child));
  if (!process.listeners('disconnect').includes(runIsGone)) process.once('disconnect', runIsGone);
}

/** Kills every process that a test started, and waits until each is gone. */
export async function stopAll(): Promise<void> {
  await Promise.all([...running].map(kill));
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
}

/**
 * Kills a process that is paused when this one dies. It waits for a line, and the end of its input
 * without one means that nobody is left to resume the process. It is in a group of its own, so that
 * what ends the test run does not end it too. Returns how to dismiss it.
 */
function watchPaused(child: ChildProcess): () => void {
  const watcher = spawn(
    '/bin/sh',
    ['-c', 'read -r line || kill -KILL "$1"', 'db-lock-watcher', String(child.pid)],
    { stdio: ['pipe', 'ignore', 'ignore'], detached: true },
  );
  watcher.stdin.on('error', () => {});
  watcher.unref();
  return () => watcher.stdin.end('resumed\n');
}

/** Loaded into a whole app before it starts: the end of its input is the end of the test process. */
const ENDS_WITH_INPUT = `data:text/javascript,${encodeURIComponent(
  "process.stdin.on('end', () => process.exit()).resume().unref();",
)}`;

export type SecondProcess = Awaited<ReturnType<typeof startProcess>>;

export async function startProcess() {
  const child = spawn(
    process.execPath,
    [
      '--expose-gc',
      '--disable-warning=ExperimentalWarning',
      '--import',
      import.meta.resolve('tsx'),
      import.meta.filename,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  keep(child);
  let dismiss: (() => void) | undefined;
  child.once('exit', () => dismiss?.());
  // A write to a process that was killed is no error of the test.
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const said = async (): Promise<string> => {
    const { value, done } = await lines.next();
    if (done) throw new Error('The second process has ended.');
    return value as string;
  };
  const tell = (order: Order): Promise<string> => {
    child.stdin.write(`${JSON.stringify(order)}\n`);
    return said();
  };
  if ((await said()) !== 'ready') throw new Error('The second process did not start.');
  return {
    /** `open`, the code of the failure, or `stopped` when it stands still. */
    open: (folder: string, options: Omit<Order & { do: 'open' }, 'do' | 'folder'> = {}) =>
      tell({ do: 'open', folder, ...options }),
    /** Lets a first start that stands still go on, and answers like `open`. */
    goOn: () => {
      child.stdin.write('\n');
      return said();
    },
    /** `open`, or the code of the failure. */
    app: (folder: string, demo: boolean, at = 0) => tell({ do: 'app', folder, demo, at }),
    close: () => tell({ do: 'close' }),
    collect: () => tell({ do: 'collect' }),
    pause: () => {
      dismiss = watchPaused(child);
      child.kill('SIGSTOP');
    },
    resume: () => {
      child.kill('SIGCONT');
      dismiss?.();
    },
    /** As a crash does: nothing is closed. */
    kill: () => kill(child),
  };
}

/**
 * Starts the whole app as the container does, in a folder without a `.env`. Answers once it listens
 * or has ended: `code` is null while it runs, and `said` is its log.
 */
export async function startWholeApp(data_dir: string, demo = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'jellyport-app-'));
  const child = spawn(
    process.execPath,
    [
      ...['--import', ENDS_WITH_INPUT, '--import', import.meta.resolve('tsx')],
      join(import.meta.dirname, '../../server/index.ts'),
    ],
    {
      cwd,
      env: {
        ...process.env,
        JELLYPORT_DATA_DIR: data_dir,
        JELLYPORT_DEMO: String(demo),
        HOST: '127.0.0.1',
        PORT: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  keep(child);
  const ended = new Promise<number | null>((resolve) =>
    child.once('close', (code) => {
      rmSync(cwd, { recursive: true, force: true });
      resolve(code);
    }),
  );
  let said = '';
  const listens = new Promise<null>((resolve) => {
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (text) => {
        said += String(text);
        if (said.includes('Jellyport listening')) resolve(null);
      });
  });
  const code = await Promise.race([ended, listens]);
  return {
    code,
    said: said.replace(/^\(.*\n/gm, '').replace(/^.*ExperimentalWarning.*\n/gm, ''),
    /** As `docker stop` asks for it. */
    stop: () => {
      child.kill('SIGTERM');
      return ended;
    },
  };
}

/**
 * The records of a folder that a running app holds, opened a second time to look at what it saved
 * and to save what time would have brought. No product code may do this (`db-lock.test.ts`).
 */
export function openBeside(data_dir: string): Records {
  const files = dataFiles(data_dir);
  const vault = new Vault(new SecretCipher(readFileSync(files.key, 'utf8')));
  const db = new DatabaseSync(files.database);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL');
  return new SqliteRecords(db, vault, false);
}

// --- in the second process -----------------------------------------------------------------------

async function serve(): Promise<void> {
  let records: { close(): unknown } | undefined;
  const say = (line: string) => process.stdout.write(`${line}\n`);
  /** Blocks this process, as the first start itself does. The end of the input lets it go on too. */
  const standStill = () => {
    say('stopped');
    const nap = new Int32Array(new SharedArrayBuffer(4));
    for (;;)
      try {
        readSync(0, Buffer.alloc(1));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
        Atomics.wait(nap, 0, 0, 10);
      }
  };
  const carryOut = async (order: Order): Promise<string> => {
    switch (order.do) {
      case 'open':
        records = await openDataFolder(
          { data_dir: order.folder, observe_only: order.observe_only ?? false },
          { after: (step) => step === order.stop_after && standStill() },
        );
        return 'open';
      case 'app': {
        const { createApp } = await import('../../server/main.js');
        while (Date.now() < order.at);
        records = await createApp({ dataDir: order.folder, demo: order.demo, log: () => {} });
        return 'open';
      }
      case 'close':
        await records?.close();
        return 'closed';
      case 'collect':
        for (let round = 0; round < 5; round++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          global.gc!();
        }
        return 'collected';
    }
  };
  say('ready');
  for await (const line of createInterface({ input: process.stdin }))
    if (line)
      say(
        await carryOut(JSON.parse(line) as Order).catch((error: unknown) =>
          String((error as { code?: unknown }).code ?? error),
        ),
      );
  await records?.close();
}

if (process.argv[1] === import.meta.filename) await serve();
