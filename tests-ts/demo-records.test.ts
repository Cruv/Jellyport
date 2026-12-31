/** The folder of a demo (1.7) with the real records (1.1) in it. */
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { PersonRead, Records } from '../server/contracts.js';
import { openRecords } from '../server/db/index.js';
import { claimDemoFolder, refuseDemoData } from '../server/demo.js';
import type { DiscordId } from '../server/http/answers.js';

let root: string;
const open = new Set<Records>();
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'jellyport-demo-test-'))));
afterEach(() => {
  for (const records of open) records.close();
  open.clear();
  rmSync(root, { recursive: true, force: true });
});

async function records(folder: string) {
  const opened = await openRecords({ data_dir: folder, observe_only: false });
  open.add(opened);
  return opened;
}
function close(opened: Records) {
  opened.close();
  open.delete(opened);
}
/** As 3.2 will start a demo. */
async function startDemo(folder: string) {
  const claim = claimDemoFolder(folder);
  const opened = await records(folder);
  claim.seal();
  return opened;
}
function add(to: Records, id: string, name: string) {
  const person: PersonRead & { discord_id: DiscordId } = {
    discord_id: id as DiscordId,
    name,
    nickname: null,
    display_name: null,
    joined_at: '2026-10-01T00:00:00.000Z',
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
  };
  to.change((change) => {
    change.readPerson(person);
  });
}
const names = (from: Records) => from.view().people.map((person) => person.name);
const refused = expect.objectContaining({ code: 'demo_folder_refused' });
function refusal(folder: string): unknown {
  try {
    claimDemoFolder(folder);
  } catch (error) {
    return error;
  }
  return null;
}

it('is opened again, three times in a row, with the people of the first run', async () => {
  const folder = join(root, 'demo');
  const first = await startDemo(folder);
  add(first, '11', 'juniper');
  add(first, '12', 'marlowe');
  close(first);
  for (let start = 0; start < 3; start++) {
    const again = await startDemo(folder);
    expect(names(again).sort()).toEqual(['juniper', 'marlowe']);
    close(again);
  }
});

it('is opened again after the demo was killed', async () => {
  const folder = join(root, 'demo');
  const running = await startDemo(folder);
  add(running, '11', 'juniper');
  // The files as they lie there while it runs: nothing has been tidied up.
  const left = join(root, 'left');
  cpSync(folder, left, { recursive: true });
  close(running);
  const again = await startDemo(left);
  expect(names(again)).toEqual(['juniper']);
});

it("is never the folder of a real installation, and a real one is never a demo's", async () => {
  const real = join(root, 'real');
  close(await records(real));
  expect(refusal(real)).toEqual(refused);
  // Still a real one, and as it was: the app opens it, and a start that is no demo may.
  refuseDemoData(real);
  close(await records(real));

  const demo = join(root, 'demo');
  close(await startDemo(demo));
  const before = readdirSync(demo).sort();
  // A start that is no demo refuses it before it opens anything, every time.
  for (const _ of [1, 2])
    expect(() => refuseDemoData(demo)).toThrow(
      expect.objectContaining({ code: 'demo_data_found' }),
    );
  expect(readdirSync(demo).sort()).toEqual(before);
  // It is still the demo's.
  close(await startDemo(demo));
});

it('is not accepted with the database of another folder', async () => {
  const other = join(root, 'other');
  const real = await records(other);
  add(real, '13', 'somebody_real');
  close(real);
  const folder = join(root, 'demo');
  close(await startDemo(folder));
  const database = join(folder, 'jellyport-1.db');
  const own = readFileSync(database);
  writeFileSync(database, readFileSync(join(other, 'jellyport-1.db')));
  expect(refusal(folder)).toEqual(refused);
  // It is the database that decides: with its own one the demo starts.
  writeFileSync(database, own);
  close(await startDemo(folder));
  // Another key beside it does not help either.
  writeFileSync(join(folder, 'jellyport-1.key'), randomBytes(32).toString('base64url'));
  expect(refusal(folder)).toEqual(refused);
});

it('is refused after a first start that broke off, until it is emptied', async () => {
  const folder = join(root, 'demo');
  claimDemoFolder(folder);
  close(await records(folder)); // `seal` never came.
  expect(refusal(folder)).toEqual(refused);
  rmSync(folder, { recursive: true });
  mkdirSync(folder);
  close(await startDemo(folder));
  close(await startDemo(folder));
});
