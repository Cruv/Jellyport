/** Runs a command of the server as the owner does, in a folder where nothing can be found by chance. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Put under the command: every way to another address is written down and never taken. */
const NO_NETWORK = `
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const refuse = (what) => () => {
  process.stderr.write('NETWORK ' + what + '\\n');
  throw new Error('No network in this test.');
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [first] = Array.isArray(args[0]) ? args[0] : args;
  const pipe = typeof first === 'string' ? first : first?.path;
  return pipe ? connect.apply(this, args) : refuse('connect')();
};
dgram.Socket.prototype.send = refuse('send');
dgram.Socket.prototype.connect = refuse('datagram');
for (const module of [dns, dns.promises])
  for (const name of Object.keys(module))
    if (/^(lookup|resolve|reverse)/.test(name)) module[name] = refuse(name);
globalThis.fetch = refuse('fetch');
syncBuiltinESMExports();
`;

export interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Everything it said. */
  readonly output: string;
}

export function runCommand(
  file: 'reset-auth.ts' | 'verify-backup-cli.ts',
  args: readonly string[],
  /** Null leaves the variable out. */
  data_dir: string | null,
  /** The text of a `.env` file in the present folder of the command. */
  dotenv?: string,
): CommandResult {
  const folder = mkdtempSync(join(tmpdir(), 'jellyport-command-'));
  try {
    const guard = join(folder, 'no-network.mjs');
    writeFileSync(guard, NO_NETWORK);
    if (dotenv !== undefined) writeFileSync(join(folder, '.env'), dotenv);
    const { JELLYPORT_DATA_DIR: _, ...env } = process.env;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(guard).href,
        '--import',
        import.meta.resolve('tsx'),
        join(import.meta.dirname, '../../server', file),
        ...args,
      ],
      {
        cwd: folder,
        env: { ...env, ...(data_dir === null ? {} : { JELLYPORT_DATA_DIR: data_dir }) },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    if (stderr.includes('NETWORK')) throw new Error(`The command used the network: ${stderr}`);
    return { status, stdout, stderr, output: stdout + stderr };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
