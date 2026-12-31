// A server on which a part for the copies is missing (task 3.4, decision B). The whole day without
// it is in `first-day.test.ts`; here are the two ways in which it can be missing, and what becomes of
// work that asks for a copy all the same.
import { afterEach, describe, expect, it } from 'vitest';
import type { FileReasonCode } from '../../server/http/codes.js';
import { startScenario, uuid, type Scenario } from './scenario.js';

let s: Scenario;
afterEach(async () => {
  await s.close();
  delete process.env.JELLYPORT_SNAPSHOT_DIR;
});

describe.each<[string, FileReasonCode, { helper: boolean; folder: boolean }]>([
  ['the shared folder', 'folder_missing', { helper: false, folder: false }],
  ['the helper behind the shared folder', 'helper_missing', { helper: false, folder: true }],
])('without %s', (_part, reason, parts) => {
  it('Setup says so, no copy is offered, and work that needs one stops instead of waiting', async () => {
    s = await startScenario({
      // The world takes such variables away when it starts, and the app reads this one after it.
      prepare: (_change, world) => {
        world.files.makeEmby();
        if (parts.folder) process.env.JELLYPORT_SNAPSHOT_DIR = world.folders.snapshots;
      },
    });
    expect((await s.settings()).backups.status).toMatchObject(parts);
    const { people } = await s.state();
    for (const { name } of people)
      for (const { code } of (await s.t.page(name)).next) expect(code).toBe('say_whose');

    // As if the files had gone between the tap and the work.
    const begin = (name: string, kind: 'move' | 'copy' | 'end_emby') => {
      const emby = s.t.account('emby', name).id;
      const jellyfin =
        kind === 'move' ? { slot: 1, typed_name: null } : s.t.account('jellyfin', name).id;
      const asked = { pairs: [{ emby, jellyfin }] };
      const person_id = s.t.person(name).id;
      return s.t.make({ kind, asked, person_id, by: 'owner', request_id: uuid() } as never).id;
    };
    const work = [begin('bramble', 'move'), begin('juniper', 'copy')];
    await s.pass(5);
    for (const id of work) expect(s.t.work(id)).toMatchObject({ state: 'stopped' });
    for (const name of ['bramble', 'juniper'])
      expect(await s.need(name, 'work_stopped')).toMatchObject({
        facts: { refusal: { code: 'history_not_ready', facts: { reason } } },
      });
    // Emby does not end without a copy either.
    const { id } = s.t.person('juniper');
    const leave = { seen: s.t.seen('juniper'), question: 'work_stopped', work_id: work[1] };
    expect((await s.ask('POST /api/people/:id/leave', leave, { id })).status).toBe(200);
    const end = begin('juniper', 'end_emby');
    await s.pass(5);
    expect(s.t.work(end).state).toBe('stopped');
    expect(s.isOn('emby', 'juniper')).toBe(true);
    expect(s.wrote()).toEqual([]);

    // Days later nothing waits for a file, and nothing more is asked about the backups.
    await s.pass(73 * 60);
    expect((await s.state()).work).toEqual([]);
    expect(s.world.files.changes()).toEqual([]);
  }, 30_000);
});
