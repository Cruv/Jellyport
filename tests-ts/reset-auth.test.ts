import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  NewWork,
  Occasion,
  Records,
  RecordsChange,
  Target,
  WorkAsked,
} from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import type {
  AccountId,
  DiscordId,
  PersonId,
  PlainText,
  Secret,
  ServerAccountId,
  ServerId,
  Time,
} from '../server/http/answers.js';
import { createApp } from '../server/main.js';
import { refuse } from '../server/refuse.js';
import { startupFailureDetail, StartError } from '../server/startup.js';
import { runCommand } from './fixtures/command.js';
import { materializeOldVolume, VOLUME_FILES } from './fixtures/old-volume/index.js';

vi.setConfig({ testTimeout: 60_000 });

const JELLYFIN = 'original-server' as ServerId<'jellyfin'>;
const ELSEWHERE = 'another-server' as ServerId<'jellyfin'>;
const EMBY = 'emby-server' as ServerId<'emby'>;
const ADDRESS = 'http://jellyfin.test:8096';
const AT = '2030-01-01T00:00:00.000Z';

const directories: string[] = [];
const opened = new Set<Records>();
afterEach(() => {
  for (const records of opened) records.close();
  opened.clear();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
function folder() {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-reset-'));
  directories.push(directory);
  return directory;
}
async function open(directory: string) {
  const records = await openRecords({ data_dir: directory, observe_only: false });
  opened.add(records);
  return records;
}
async function inside<T>(directory: string, read: (records: Records) => T): Promise<T> {
  const records = await open(directory);
  try {
    return read(records);
  } finally {
    records.close();
    opened.delete(records);
  }
}
const reset = (directory: string | null, ...args: string[]) =>
  runCommand('reset-auth.ts', args, directory);

/** Paired with Jellyfin and Emby. One person has an account on each, and one on another Jellyfin. */
async function existingInstallation() {
  const directory = folder();
  const person = await inside(directory, (records) =>
    records.change((change) => {
      change.saveSetting('signin', { state: 'configured' });
      change.saveSetting('jellyfin', {
        state: 'connected',
        url: ADDRESS,
        key: 'test-service-key' as Secret,
        server_id: JELLYFIN,
        key_name: 'test-key',
        public_url: 'https://watch.test',
        template_id: 'template' as ServerAccountId<'jellyfin'>,
      });
      change.saveSetting('emby', {
        state: 'connected',
        url: 'http://emby.test:8096',
        key: 'test-emby-key' as Secret,
        server_id: EMBY,
      });
      const id = change.readPerson({
        discord_id: '11' as DiscordId,
        name: 'casey',
        nickname: null,
        display_name: null,
        joined_at: AT,
        name_changed_at: null,
        in_server: true,
        roles: [],
        plan: null,
        plan_was: null,
        plan_smaller: false,
        plan_smaller_accounts: null,
        plan_changed_at: null,
        qualifies: false,
        qualifies_changed_at: null,
        ever_qualified: false,
      });
      const seen = { protected: false, last_seen_at: AT, missing_since: null, is_on: true };
      const accounts = [
        change.readAccount({
          ...seen,
          server: 'jellyfin',
          server_id: JELLYFIN,
          account_id: 'remote-casey' as ServerAccountId<'jellyfin'>,
          name: 'casey',
        }),
        change.readAccount({
          ...seen,
          server: 'emby',
          server_id: EMBY,
          account_id: 'emby-casey' as ServerAccountId<'emby'>,
          name: 'casey',
        }),
      ];
      for (const account of accounts) change.linkAccount(account, id, 1);
      // The same account ID on another server is another account.
      change.readAccount({
        ...seen,
        server: 'jellyfin',
        server_id: ELSEWHERE,
        account_id: 'remote-casey' as ServerAccountId<'jellyfin'>,
        name: 'casey',
      });
      return id;
    }),
  );
  return { directory, person };
}
const work = (person_id: PersonId, kind: 'owner' | 'held' | 'waiting'): NewWork =>
  kind === 'owner'
    ? {
        person_id,
        kind: 'make',
        asked: { accounts: [{ slot: 2, typed_name: null }] },
        by: 'owner',
        request_id: 'request' as PlainText,
      }
    : {
        person_id,
        kind: 'turn_off',
        asked: { accounts: [], because: 'plan' },
        by: 'automatic',
        occasion: AT as Occasion,
        held: kind === 'held',
      };
const RUNNING = { state: 'running', waits_for: null, code: null, finished_at: null } as const;
/** Work for one more person, whose accounts have the numbers in `asked`. Returns its ID. */
function openWork<K extends 'make' | 'end_emby' | 'turn_off'>(
  change: RecordsChange,
  name: string,
  kind: K,
  asked: WorkAsked[K],
) {
  const created = change.createWork({
    person_id: change.addPerson(name, name as PlainText).person,
    kind,
    asked,
    by: 'owner',
    request_id: 'request' as PlainText,
  } as NewWork);
  if (created.how !== 'created') throw new Error(created.how);
  return created.work.id;
}
const ids = (change: RecordsChange) => {
  const { accounts } = change.view();
  return {
    emby: accounts.find(({ server }) => server === 'emby')!.id as AccountId<'emby'>,
    jellyfin: accounts.find(({ server_id }) => server_id === JELLYFIN)!.id as AccountId<'jellyfin'>,
  };
};
const EMBY_ACCOUNT: Target<'emby'> = {
  server: 'emby',
  server_id: EMBY,
  account_id: 'emby-casey' as ServerAccountId<'emby'>,
  name: 'casey',
};
const JELLYFIN_ACCOUNT: Target<'jellyfin'> = {
  server: 'jellyfin',
  server_id: JELLYFIN,
  account_id: 'remote-casey' as ServerAccountId<'jellyfin'>,
  name: 'casey',
};
const TURN_OFF = { item: 0, planned: null, is_on: null };
/** The turn-off of the Emby account, sent as the first step of this work. */
function sendTurnOff(change: RecordsChange, work_id: ReturnType<typeof openWork>) {
  const key = { work_id, n: 1, attempt: 1 };
  change.moveWork(work_id, RUNNING);
  change.addStep(key, 'turn_off', TURN_OFF);
  change.markSent<'turn_off'>({
    key,
    action: 'turn_off',
    target: EMBY_ACCOUNT,
    facts: TURN_OFF,
    login: null,
  });
  return key;
}
/** An End Emby whose Emby account is off, and whose message to the person has no known result. */
function lastCopy(change: RecordsChange) {
  const id = openWork(change, 'robin', 'end_emby', { pairs: [ids(change)] });
  change.settleStep<'turn_off'>(sendTurnOff(change, id), { state: 'done', value: TURN_OFF });
  const key = { work_id: id, n: 2, attempt: 1 };
  const facts = { item: 0, message_id: null };
  const robin = change.view().work.find((one) => one.id === id)!.person_id;
  change.addStep(key, 'send_emby_off', facts);
  change.markSent<'send_emby_off'>({
    key,
    action: 'send_emby_off',
    target: { person_id: robin, discord_id: '11' as DiscordId, account: JELLYFIN_ACCOUNT },
    facts,
    login: null,
  });
  change.settleStep(key, { state: 'unknown', refusal: refuse('result_unknown') });
  change.moveWork(id, {
    state: 'waiting',
    waits_for: 'next_emby_file',
    code: null,
    finished_at: null,
  });
  return id;
}

const everything = (records: Records) => ({
  view: records.view(),
  history: records.history({ before: null, person_id: null, find: null, limit: 50 }),
  jellyfin: records.setting('jellyfin'),
  signin: records.setting('signin'),
  switches: records.setting('switches'),
});

describe('disconnecting Jellyfin', () => {
  it('needs no password or code, keeps the data and the server, and erases the key', async () => {
    const { directory } = await existingInstallation();
    const key = readFileSync(join(directory, 'jellyport-1.key'));
    const before = await inside(directory, everything);
    const result = reset(directory);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('complete setup with your Jellyfin administrator account');
    expect(result.output).not.toMatch(/setup code|test-service-key|jellyfin\.test/i);
    const after = await inside(directory, everything);
    expect(after.signin).toEqual({ state: 'pending' });
    expect(after.jellyfin).toEqual({
      ...before.jellyfin,
      state: 'not_connected',
      key: null,
      key_name: null,
    });
    expect(after.view.accounts).toEqual(before.view.accounts);
    expect(after.view.people).toEqual(before.view.people);
    expect(after.view.settings.emby).toEqual({ connected: true });
    expect(after.history[0]).toMatchObject({
      code: 'server_disconnected',
      facts: { server: 'jellyfin' },
    });
    expect(readFileSync(join(directory, 'jellyport-1.key'))).toEqual(key);
  });

  it('can name a new address and still accepts only the original server', async () => {
    const { directory } = await existingInstallation();
    expect(reset(directory, '--server-url', 'https://new-jellyfin.test/base/').status).toBe(0);
    // A second time, to correct it. Nothing is disconnected twice.
    expect(reset(directory, '--server-url', 'https://newer-jellyfin.test').status).toBe(0);
    const after = await inside(directory, everything);
    expect(after.signin).toEqual({ state: 'pending' });
    expect(after.jellyfin).toMatchObject({
      state: 'not_connected',
      url: 'https://newer-jellyfin.test',
      server_id: JELLYFIN,
    });
    expect(after.history.map(({ code }) => code)).toEqual(['server_disconnected']);
  });

  it.each([
    ['--server-url', 'https://admin:private-password@jellyfin.test'],
    ['--server-url', 'javascript:private-password'],
    ['--unknown', 'private-password'],
    ['--forget-server'],
    ['private-password'],
  ])('refuses wrong arguments, changes nothing and does not repeat them: %s', async (...args) => {
    const { directory } = await existingInstallation();
    const before = await inside(directory, everything);
    const result = reset(directory, ...args);
    expect(result.status).toBe(1);
    expect(result.output).not.toContain('private-password');
    expect(await inside(directory, everything)).toEqual(before);
  });

  it.each(['held', 'waiting', 'running'] as const)(
    'passes over automatic work that is %s and leaves the work of the owner',
    async (kind) => {
      const { directory, person } = await existingInstallation();
      await inside(directory, (records) =>
        records.change((change) => {
          const other = change.addPerson('robin', 'person' as PlainText).person;
          const created = change.createWork(work(person, kind === 'held' ? 'held' : 'waiting'));
          if (created.how !== 'created') throw new Error(created.how);
          if (kind === 'running') {
            change.moveWork(created.work.id, RUNNING);
            change.addStep({ work_id: created.work.id, n: 1, attempt: 1 }, 'turn_off', TURN_OFF);
          }
          change.createWork(work(other, 'owner'));
        }),
      );
      const result = reset(directory);
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('already begun');
      const { view, history } = await inside(directory, everything);
      expect(view.work.map(({ by, state, code }) => [by, state, code])).toEqual([
        ['automatic', 'done', 'changed'],
        ['owner', 'waiting', null],
      ]);
      expect(history.filter(({ code }) => code === 'work_ended')).toMatchObject([
        { person_id: person, facts: { kind: 'turn_off', state: 'done', code: 'changed' } },
      ]);
    },
  );

  it('leaves automatic work that has sent something open, and says so', async () => {
    const { directory, person } = await existingInstallation();
    await inside(directory, (records) =>
      records.change((change) => {
        const created = change.createWork(work(person, 'waiting'));
        if (created.how !== 'created') throw new Error(created.how);
        const { id } = created.work;
        change.settleStep<'turn_off'>(sendTurnOff(change, id), { state: 'done', value: TURN_OFF });
        change.addStep({ work_id: id, n: 2, attempt: 1 }, 'turn_off', TURN_OFF);
      }),
    );
    const before = await inside(directory, everything);
    const result = reset(directory);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('already begun. It stays open and can go on: 1.');
    const { view, history } = await inside(directory, everything);
    expect([view.work, view.steps]).toEqual([before.view.work, before.view.steps]);
    expect(history.map(({ code }) => code)).toEqual(['server_disconnected']);
  });

  it('turns both switches off, once, and says so', async () => {
    const { directory } = await existingInstallation();
    await inside(directory, (records) =>
      records.change((change) =>
        change.saveSetting('switches', {
          make: { on_since: AT as Time, ever_on: true },
          turn_off: { on_since: AT as Time, ever_on: true },
        }),
      ),
    );
    const result = reset(directory);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Both switches are off now');
    const off = { on_since: null, ever_on: true };
    const once = await inside(directory, everything);
    expect(once.switches).toEqual({ make: off, turn_off: off });
    const because = 'jellyfin_disconnected';
    expect(once.history.filter(({ code }) => code === 'switch_changed')).toMatchObject([
      { person_id: null, facts: { switch: 'turn_off', on: false, because } },
      { person_id: null, facts: { switch: 'make', on: false, because } },
    ]);
    expect(reset(directory).status).toBe(0);
    expect(await inside(directory, everything)).toEqual(once);
  });

  it('writes no change of a switch that was off', async () => {
    const { directory } = await existingInstallation();
    const make = { on_since: null, ever_on: true };
    await inside(directory, (records) =>
      records.change((change) =>
        change.saveSetting('switches', {
          make,
          turn_off: { on_since: AT as Time, ever_on: true },
        }),
      ),
    );
    expect(reset(directory).status).toBe(0);
    const { switches, history } = await inside(directory, everything);
    expect(switches.make).toEqual(make);
    expect(history.filter(({ code }) => code === 'switch_changed')).toMatchObject([
      { facts: { switch: 'turn_off' } },
    ]);
  });

  it('is refused while the app has the database open, and works once it is closed', async () => {
    const { directory, person } = await existingInstallation();
    const running = await open(directory);
    const before = everything(running);
    const refused = reset(directory);
    expect(refused).toMatchObject({ status: 1, stdout: '' });
    expect(refused.stderr).toContain('Another Jellyport is already using this data directory.');
    expect(everything(running)).toEqual(before);
    running.close();
    expect(reset(directory).status).toBe(0);
    const app = await open(directory);
    expect(app.setting('signin')).toEqual({ state: 'pending' });
    expect(app.connections().jellyfin).toMatchObject({ state: 'not_connected', key: null });
    app.change((change) => change.setKeep(person, 'free'));
    expect(app.person(person)?.keep).toBe('free');
  });
});

describe('forgetting a replaced Jellyfin', () => {
  const forget = (directory: string, id: string, ...more: string[]) =>
    reset(directory, '--forget-server', id, ...more);

  it('is impossible while that server is connected, whatever its work is doing', async () => {
    const { directory } = await existingInstallation();
    await inside(directory, (records) =>
      records.change((change) =>
        sendTurnOff(change, openWork(change, 'robin', 'end_emby', { pairs: [ids(change)] })),
      ),
    );
    const before = await inside(directory, everything);
    const result = forget(directory, JELLYFIN);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('still connected');
    expect(await inside(directory, everything)).toEqual(before);
  });

  it('removes the records of that server only, after the ID that the reset named', async () => {
    const { directory } = await existingInstallation();
    const first = reset(directory);
    const id = /--forget-server (\S+)/.exec(first.stdout)?.[1];
    expect(id).toBe(JELLYFIN);
    const before = await inside(directory, everything);
    const result = forget(directory, id!, '--server-url', 'http://replacement.test:8096');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('with 1 account records');
    const after = await inside(directory, everything);
    expect(after.jellyfin).toEqual({
      ...before.jellyfin,
      url: 'http://replacement.test:8096',
      server_id: null,
      template_id: null,
    });
    expect(after.view.accounts).toEqual(
      before.view.accounts.filter(
        ({ server, server_id }) => server !== 'jellyfin' || server_id !== JELLYFIN,
      ),
    );
    expect(after.view.accounts).toHaveLength(2);
    expect(after.view.people).toEqual(before.view.people);
    expect(after.view.settings.emby).toEqual({ connected: true });
    expect(after.history.slice(1)).toEqual(before.history);
    expect(after.history[0]).toMatchObject({
      code: 'server_forgotten',
      facts: { server: 'jellyfin', accounts: 1 },
    });
  });

  it.each([[ELSEWHERE], [EMBY], ['']])('refuses the ID %j of another server', async (id) => {
    const { directory } = await existingInstallation();
    reset(directory);
    const before = await inside(directory, everything);
    const result = forget(directory, id);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Nothing was removed');
    expect(await inside(directory, everything)).toEqual(before);
  });

  it('stops all open work, for either server, and a waiting last copy, in the same run', async () => {
    const { directory } = await existingInstallation();
    reset(directory);
    const stopped = await inside(directory, (records) =>
      records.change((change) => {
        const { emby, jellyfin } = ids(change);
        // One step has its result and the next one waits.
        const begun = openWork(change, 'sam', 'turn_off', {
          accounts: [emby, jellyfin],
          because: 'owner',
        });
        const done = sendTurnOff(change, begun);
        change.settleStep<'turn_off'>(done, { state: 'done', value: TURN_OFF });
        change.addStep({ ...done, n: 2 }, 'turn_off', TURN_OFF);
        return [
          begun,
          openWork(change, 'jo', 'make', { accounts: [{ slot: 1, typed_name: null }] }),
          lastCopy(change),
          openWork(change, 'kim', 'turn_off', { accounts: [emby], because: 'owner' }),
        ];
      }),
    );
    const before = await inside(directory, everything);
    const result = forget(directory, JELLYFIN);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('was stopped, for either server: 4.');
    expect(result.stdout).toContain('not known: 0.');
    expect(result.stdout).not.toContain('may exist');
    const { view, history, jellyfin } = await inside(directory, everything);
    expect(jellyfin.server_id).toBeNull();
    expect(view.work.map(({ id, state, code }) => [id, state, code])).toEqual(
      stopped.map((id) => [id, 'stopped', 'stopped_by_owner']),
    );
    expect(view.steps).toEqual(before.view.steps);
    expect(view.answers).toEqual([]);
    expect(history.slice(0, history.length - before.history.length)).toMatchObject([
      { code: 'server_forgotten' },
      ...(['turn_off', 'end_emby', 'make', 'turn_off'] as const).map((kind) => ({
        code: 'work_ended',
        facts: { kind, state: 'stopped', code: 'stopped_by_owner' },
      })),
    ]);
  });

  it('leaves work with a result that is not known, and its step as it is', async () => {
    const { directory } = await existingInstallation();
    reset(directory);
    const id = await inside(directory, (records) =>
      records.change((change) => {
        openWork(change, 'jo', 'make', { accounts: [{ slot: 1, typed_name: null }] });
        const work_id = openWork(change, 'robin', 'end_emby', { pairs: [ids(change)] });
        const refusal = refuse('result_unknown');
        change.settleStep(sendTurnOff(change, work_id), { state: 'unknown', refusal });
        change.moveWork(work_id, { ...RUNNING, state: 'checking' });
        return work_id;
      }),
    );
    const before = await inside(directory, everything);
    const result = forget(directory, JELLYFIN);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('was stopped, for either server: 1.');
    expect(result.stdout).toContain('not known: 1.');
    expect(result.stdout).toContain('An account that it was making may exist');
    // This one was turning an Emby account off, on a server that is still there.
    expect(result.stdout).not.toContain('Its accounts');
    const { view, history } = await inside(directory, everything);
    expect(view.steps).toEqual(before.view.steps);
    expect(view.steps.map(({ state }) => state)).toEqual(['unknown']);
    const left = view.work.find((one) => one.id === id)!;
    expect(left).toMatchObject({ state: 'stopped', code: 'result_unknown' });
    const { person_id } = left;
    // So the app does not ask about it again.
    expect(view.answers).toMatchObject([{ person_id, question: 'work_stopped', fact: String(id) }]);
    expect(history.filter((line) => line.person_id === person_id)).toMatchObject([
      { code: 'work_ended', facts: { kind: 'end_emby', state: 'stopped', code: 'result_unknown' } },
      { code: 'question_left', facts: { question: 'work_stopped' } },
    ]);
  });

  it('changes nothing while a step is sent, and says how to go on', async () => {
    const { directory } = await existingInstallation();
    reset(directory);
    await inside(directory, (records) =>
      records.change((change) => {
        // These two could be ended, and come first.
        openWork(change, 'jo', 'make', { accounts: [{ slot: 1, typed_name: null }] });
        const refusal = refuse('result_unknown');
        const { emby } = ids(change);
        const checking = openWork(change, 'kim', 'turn_off', {
          accounts: [emby],
          because: 'owner',
        });
        change.settleStep(sendTurnOff(change, checking), { state: 'unknown', refusal });
        sendTurnOff(change, openWork(change, 'robin', 'end_emby', { pairs: [ids(change)] }));
      }),
    );
    const before = await inside(directory, everything);
    const result = forget(directory, JELLYFIN);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Nothing was removed.');
    expect(result.stderr).toContain('Start Jellyport once');
    expect(await inside(directory, everything)).toEqual(before);
  });

  it('never speaks of an old address, because the saved one may be the new one', async () => {
    const { directory } = await existingInstallation();
    reset(directory, '--server-url', 'http://replacement.test:8096');
    const result = forget(directory, JELLYFIN);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('only the address that is saved now');
    expect(result.stdout).not.toContain('old address');
    expect((await inside(directory, everything)).jellyfin.url).toBe('http://replacement.test:8096');
  });

  it('is possible while held work names its accounts', async () => {
    const { directory, person } = await existingInstallation();
    reset(directory);
    await inside(directory, (records) =>
      records.change((change) =>
        change.createWork({
          person_id: person,
          kind: 'turn_off',
          asked: { accounts: [ids(change).jellyfin], because: 'plan' },
          by: 'automatic',
          occasion: AT as Occasion,
          held: true,
        }),
      ),
    );
    expect(forget(directory, JELLYFIN).status).toBe(0);
    const { view } = await inside(directory, everything);
    expect(view.accounts.map(({ server_id }) => server_id)).not.toContain(JELLYFIN);
    expect(view.work).toMatchObject([{ state: 'held' }]);
  });
});

describe('the data folder', () => {
  it('has no default, and one that .env names does not count', () => {
    const named = folder();
    for (const directory of [null, ' ']) {
      const result = runCommand('reset-auth.ts', [], directory, `JELLYPORT_DATA_DIR=${named}\n`);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('JELLYPORT_DATA_DIR is not set');
    }
    expect(readdirSync(named)).toEqual([]);
  });

  it('gets no database if it had none', () => {
    const empty = folder();
    mkdirSync(join(empty, 'other'));
    for (const directory of [empty, join(empty, 'missing')]) {
      const result = reset(directory);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('no Jellyport database');
    }
    expect(readdirSync(empty)).toEqual(['other']);
  });

  it.each([
    ['', false],
    [' into which files of the old app were put', true],
  ])('of a demo%s is refused, and nothing in it changes', async (_title, old) => {
    const directory = folder();
    if (old) {
      // As a demo that stopped before it had records leaves it.
      writeFileSync(join(directory, 'jellyport-demo'), '');
      const volume = folder();
      materializeOldVolume('full', volume);
      for (const name of VOLUME_FILES)
        writeFileSync(join(directory, name), readFileSync(join(volume, name)));
    } else await (await createApp({ dataDir: directory, demo: true, log: () => {} })).close();
    const files = () =>
      readdirSync(directory)
        .filter((name) => name !== 'jellyport-1.lock')
        .sort()
        .map((name) => [
          name,
          lstatSync(join(directory, name)).mtimeMs,
          readFileSync(join(directory, name)),
        ]);
    const before = files();
    for (const args of [[], ['--forget-server', 'some-server']]) {
      const { status, stdout, stderr } = reset(directory, ...args);
      expect({ status, stdout }).toEqual({ status: 1, stdout: '' });
      expect(stderr).toContain(startupFailureDetail(new StartError('demo_data_found')));
      expect(files()).toEqual(before);
    }
  });

  it('is left as it is without its key', async () => {
    const { directory } = await existingInstallation();
    rmSync(join(directory, 'jellyport-1.key'));
    const result = reset(directory);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing its encryption key');
    expect(existsSync(join(directory, 'jellyport-1.key'))).toBe(false);
  });

  it('may be one that the old app left, whose files stay as they are', async () => {
    const directory = folder();
    const { carried } = materializeOldVolume('full', directory);
    const old = VOLUME_FILES.map((name) => readFileSync(join(directory, name)));
    expect(reset(directory, '--server-url', 'http://moved.test:8096').status).toBe(0);
    expect(VOLUME_FILES.map((name) => readFileSync(join(directory, name)))).toEqual(old);
    const { jellyfin, signin } = await inside(directory, everything);
    expect(signin).toEqual({ state: 'pending' });
    expect(jellyfin).toMatchObject({
      state: 'not_connected',
      url: 'http://moved.test:8096',
      key: null,
      server_id: carried.jellyfin!.server_id,
      template_id: carried.jellyfin!.template_account_id,
    });
  });

  it.each([[], ['--forget-server', 'some-server']])(
    'of the old app is refused without its key, before anything is made: %s',
    (...args) => {
      const directory = folder();
      materializeOldVolume('full', directory);
      rmSync(join(directory, 'secret.key'));
      const files = () =>
        readdirSync(directory)
          .sort()
          .map((name) => [name, readFileSync(join(directory, name))]);
      const before = files();
      const result = reset(directory, ...args);
      expect(result.status).toBe(1);
      expect(result.output).toContain('Restore secret.key');
      expect(result.output).not.toContain('preserved');
      expect(files()).toEqual(before);
    },
  );

  it.each([
    ['another', randomBytes(32).toString('base64url')],
    ['a damaged', 'damaged'],
  ])('of the old app is not said to be preserved with %s key', async (_, wrong) => {
    const directory = folder();
    const { carried } = materializeOldVolume('full', directory);
    const key = readFileSync(join(directory, 'secret.key'));
    writeFileSync(join(directory, 'secret.key'), wrong);
    const first = reset(directory);
    expect(first.status).toBe(1);
    expect(first.output).toContain('Nothing could be carried over');
    expect(first.output).toContain('remove jellyport-1.db, and run');
    // The database is there now, and may be in use: nobody is told to remove it.
    const second = reset(directory);
    expect(second.status).toBe(0);
    expect(second.output).toContain('Nothing could be carried over');
    expect(second.output).not.toContain('remove jellyport-1.db');
    for (const { output } of [first, second]) expect(output).not.toContain('are preserved');
    // The way back that was named.
    writeFileSync(join(directory, 'secret.key'), key);
    rmSync(join(directory, 'jellyport-1.db'));
    expect(reset(directory).output).toContain('are preserved');
    expect((await inside(directory, everything)).jellyfin.server_id).toBe(
      carried.jellyfin!.server_id,
    );
  });

  it.each([
    [[]],
    [['--forget-server', 'some-server']],
    [['--server-url', 'http://moved.test:8096']],
    [['--forget-server', 'some-server', '--server-url', 'http://moved.test:8096']],
  ])(
    'of the old app with a wrong key ends the command, which never names the new key: %j',
    async (args) => {
      const directory = folder();
      materializeOldVolume('full', directory);
      writeFileSync(join(directory, 'secret.key'), randomBytes(32).toString('base64url'));
      // It was there before: the only key to the nightly copies of a database that was lost.
      const saved = randomBytes(32).toString('base64url');
      writeFileSync(join(directory, 'jellyport-1.key'), saved);
      const result = reset(directory, ...args);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Nothing could be carried over');
      expect(result.stderr).toContain('To try again, restore');
      expect(result.stderr).not.toContain('jellyport-1.key');
      expect(result.stderr).not.toContain('Nothing was removed');
      expect(readFileSync(join(directory, 'jellyport-1.key'), 'utf8')).toBe(saved);
      const { jellyfin, history } = await inside(directory, everything);
      expect(jellyfin.url).toBeNull();
      expect(history).toEqual([]);
    },
  );

  it('may be one whose sign-in the old app had already reset', async () => {
    const directory = folder();
    const { carried } = materializeOldVolume('signin-reset-moved', directory);
    const { server_id, sign_in_address } = carried.jellyfin!;
    expect(reset(directory).status).toBe(0);
    expect((await inside(directory, everything)).jellyfin).toMatchObject({
      url: sign_in_address,
      server_id,
    });
    // The key of the old server is not kept for the next one.
    expect(reset(directory, '--forget-server', server_id).status).toBe(0);
    expect((await inside(directory, everything)).jellyfin).toMatchObject({
      server_id: null,
      key: null,
    });
  });

  it('keeps everything if the old app used it and forgetting is refused', async () => {
    const directory = folder();
    const { carried } = materializeOldVolume('full', directory);
    const result = reset(directory, '--forget-server', carried.jellyfin!.server_id);
    expect(result.status).toBe(1);
    expect((await inside(directory, everything)).jellyfin).toMatchObject({
      state: 'connected',
      server_id: carried.jellyfin!.server_id,
    });
  });

  it('is not touched by a damaged key', async () => {
    const { directory } = await existingInstallation();
    writeFileSync(join(directory, 'jellyport-1.key'), 'damaged');
    const database = readFileSync(join(directory, 'jellyport-1.db'));
    expect(reset(directory).stderr).toContain('damaged or does not fit');
    expect(readFileSync(join(directory, 'jellyport-1.db'))).toEqual(database);
  });
});
