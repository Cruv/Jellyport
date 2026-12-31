/**
 * The two things that the owner can only do in the container, because Jellyfin is the sign-in
 * (decision E of docs/rewrite/design/04-architecture.md): disconnect it, and forget a Jellyfin that
 * was replaced. It changes Jellyport's own database and asks no server anything.
 *
 * DECISION: `.env` is not read, unlike in the app. It can name the `data` folder of a checkout, and
 * this command changes what it finds. Only the environment itself names the folder.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Records, RecordsChange } from './contracts.js';
import { dataFiles } from './db/files.js';
import { openRecords } from './db/index.js';
import { refuseDemoData } from './demo.js';
import type { PlainText } from './http/answers.js';
import { JellyfinAuthError, normalizeJellyfinUrl } from './jellyfin-auth.js';
import { refuse } from './refuse.js';
import { StartError, startupFailureDetail } from './startup.js';

/** A text of this file, which holds nothing that was typed. */
class CommandError extends Error {}

const USAGE =
  'Usage: node dist/server/reset-auth.js [--server-url http://JELLYFIN_ADDRESS:8096] [--forget-server OLD_SERVER_ID]';

function options() {
  let values;
  try {
    ({ values } = parseArgs({
      options: { 'server-url': { type: 'string' }, 'forget-server': { type: 'string' } },
    }));
  } catch {
    throw new CommandError(USAGE);
  }
  const url = values['server-url'];
  return {
    url: url === undefined ? null : normalizeJellyfinUrl(url),
    forget: values['forget-server'] ?? null,
  };
}

/** Erases the key and keeps the server ID, so that only the same server is accepted again (E). */
function disconnect(change: RecordsChange, url: PlainText | null): void {
  const jellyfin = change.setting('jellyfin');
  change.saveSetting('signin', { state: 'pending' });
  change.saveSetting('jellyfin', {
    ...jellyfin,
    state: 'not_connected',
    url: url ?? jellyfin.url,
    key: null,
    key_name: null,
  });
}

/** Both of them, as when Emby is disconnected (E). One that is off already leaves no trace. */
function turnSwitchesOff(change: RecordsChange): void {
  const switches = change.setting('switches');
  const off = { ...switches };
  for (const name of ['make', 'turn_off'] as const) {
    if (switches[name].on_since === null) continue;
    off[name] = { ...switches[name], on_since: null };
    change.addHistory({
      person_id: null,
      code: 'switch_changed',
      facts: { switch: name, on: false, because: 'jellyfin_disconnected' },
    });
  }
  change.saveSetting('switches', off);
}

/**
 * Automatic work that has sent nothing is passed over, as when Emby is disconnected (E, F). Returns
 * how much of it had sent something, and so stays open.
 */
function passOver(change: RecordsChange): number {
  const { work, steps } = change.view();
  let open = 0;
  for (const { id, person_id, kind, by, finished_at } of work) {
    if (by !== 'automatic' || finished_at !== null) continue;
    if (steps.some((step) => step.work_id === id && step.sent_at !== null)) {
      open++;
      continue;
    }
    change.endWork(id, { state: 'done', code: 'changed' });
    change.addHistory({
      person_id,
      code: 'work_ended',
      facts: { kind, state: 'done', code: 'changed' },
    });
  }
  return open;
}

const NOT_CARRIED =
  'Nothing could be carried over from the earlier version of Jellyport, because jellyport.db could not be read with this secret.key. Neither file was changed.';

/** Whether the first start found old connections and could read none of them. */
const nothingCarried = (records: Records) =>
  records.setting('first_start').code === 'old_connections_unreadable';

function reset(records: Records, url: PlainText | null): readonly string[] {
  const { id, open } = records.change((change) => {
    const { state, server_id } = change.setting('jellyfin');
    if (state === 'connected')
      change.addHistory({
        person_id: null,
        code: 'server_disconnected',
        facts: { server: 'jellyfin' },
      });
    disconnect(change, url);
    turnSwitchesOff(change);
    return { id: server_id, open: passOver(change) };
  });
  return [
    'Jellyport authentication reset.',
    nothingCarried(records)
      ? `${NOT_CARRIED} Only what was set up since then is kept.`
      : 'Existing settings and account data are preserved.',
    'Both switches are off now, so no account is made or turned off automatically.',
    ...(open === 0
      ? []
      : [`Except automatic work that had already begun. It stays open and can go on: ${open}.`]),
    'Restart Jellyport and complete setup with your Jellyfin administrator account.',
    // DECISION: the owner has to name the old server to forget it, and nobody can sign in to look
    // its ID up. This is an answer in his own terminal, not a log of the app.
    ...(id === null
      ? []
      : [
          'Setup accepts only the same Jellyfin server. If that server is gone for good, forget it and its account records with this command and:',
          `  --forget-server ${id}`,
        ]),
  ];
}

const REFUSED = {
  wrong_server:
    'That is not the ID of the saved Jellyfin server. Run this command without options to disconnect it and see its ID.',
  still_connected:
    'That Jellyfin server is still connected. Run this command without options first, and make sure that the server is really gone.',
  busy: 'It is not recorded yet what came of a request that was sent. Start Jellyport once, so that it is recorded, stop it, and run this command again.',
};

/** Thrown inside a change, it also takes back what that change did before it. */
const refused = (code: keyof typeof REFUSED) =>
  new CommandError(`Nothing was removed. ${REFUSED[code]}`);

/**
 * Nobody can sign in while Jellyfin is disconnected, so forgetting it ends all open work, for either
 * server, as the owner could have done in the app (E). Work with a step whose result is not known is
 * left as "leave it" leaves it (D, F): the step stays `unknown`, and nobody is asked about it again.
 * All other work is stopped. Only a step that is `sent` refuses this: the next start of the app
 * marks it.
 *
 * DECISION: a message without a known result does not count as such a step. It concerns no account
 * and nothing depends on it.
 */
function endOpenWork(change: RecordsChange): { readonly stopped: number; readonly left: number } {
  const { work, steps } = change.view();
  let stopped = 0;
  let left = 0;
  for (const { id, person_id, kind, state, finished_at } of work) {
    if (finished_at !== null || state === 'held') continue;
    const own = steps.filter((step) => step.work_id === id);
    if (own.some((step) => step.state === 'sent')) throw refused('busy');
    const unknown = own.some(
      ({ state, action }) =>
        state === 'unknown' && action !== 'send_login' && action !== 'send_emby_off',
    );
    if (unknown) {
      left++;
      const question = 'work_stopped';
      change.saveAnswer({ person_id, question, fact: String(id), at: new Date().toISOString() });
      change.addHistory({ person_id, code: 'question_left', facts: { question } });
    } else stopped++;
    const refusal = unknown ? refuse('result_unknown') : refuse('stopped_by_owner', { copy: null });
    change.endWork(id, { state: 'stopped', refusal });
    change.addHistory({
      person_id,
      code: 'work_ended',
      facts: { kind, state: 'stopped', code: refusal.code },
    });
  }
  return { stopped, left };
}

function forget(records: Records, typed: string, url: PlainText | null): readonly string[] {
  const forgotten = records.change((change) => {
    const { server_id, state } = change.setting('jellyfin');
    if (server_id === null || server_id !== typed) throw refused('wrong_server');
    if (state === 'connected') throw refused('still_connected');
    const ended = endOpenWork(change);
    const answer = change.forgetServer('jellyfin', server_id);
    if (!answer.ok) throw refused(answer.refusal.code);
    // What is left of the old server: an old volume can still have its key.
    disconnect(change, url);
    const { accounts } = answer.value;
    change.addHistory({
      person_id: null,
      code: 'server_forgotten',
      facts: { server: 'jellyfin', accounts },
    });
    return { accounts, ...ended };
  });
  return [
    `The old Jellyfin server was forgotten, with ${forgotten.accounts} account records. Nothing was sent to any server.`,
    `Unfinished work that was stopped, for either server: ${forgotten.stopped}.`,
    `Unfinished work that was left with a result that is not known: ${forgotten.left}.`,
    ...(forgotten.left === 0
      ? []
      : [
          'What it last asked of a server may have happened all the same. An account that it was making may exist on the old Jellyfin server.',
        ]),
    'Restart Jellyport and complete setup with an administrator account of the new Jellyfin server.',
    ...(url === null
      ? [
          'Setup accepts only the address that is saved now. If the new server has another one, run this command again with --server-url first.',
        ]
      : []),
  ];
}

let records: Records | undefined;
try {
  const { url, forget: typed } = options();
  const data_dir = process.env.JELLYPORT_DATA_DIR ?? '';
  if (!data_dir.trim()) throw new StartError('data_dir_missing');
  // DECISION: opening the records would make a new installation in a folder that has none. That is
  // never what somebody wants who resets one, and most likely the folder is the wrong one.
  const files = dataFiles(data_dir);
  const first = !existsSync(files.database);
  if (first && !existsSync(files.oldDatabase))
    throw new CommandError('There is no Jellyport database in the data directory.');
  // The first start reads the old connections once and never again, so not without their key.
  if (first && !existsSync(files.oldKey))
    throw new CommandError(
      'The secret.key of the earlier version is missing, so its connections could not be read. Restore secret.key from the same backup as jellyport.db and try again. Nothing was changed.',
    );
  // It creates no work, so it is given the stricter answer.
  records = await openRecords({
    data_dir,
    observe_only: true,
    once_held: () => {
      refuseDemoData(data_dir);
    },
  });
  // This run made the database, so there is nothing to reset or to forget. The new key is never
  // named: if it was there before, it can be the only one that opens the nightly copies (I).
  if (first && nothingCarried(records))
    throw new CommandError(
      `${NOT_CARRIED} To try again, restore the matching jellyport.db and secret.key, remove jellyport-1.db, and run this command again. To go on without the old connections, start Jellyport and set it up as new.`,
    );
  const lines = typed === null ? reset(records, url) : forget(records, typed, url);
  for (const line of lines) console.log(line);
} catch (error) {
  const known = error instanceof CommandError || error instanceof JellyfinAuthError;
  console.error(
    `Jellyport authentication could not be reset. ${known ? error.message : startupFailureDetail(error)}`,
  );
  process.exitCode = 1;
} finally {
  records?.close();
}
