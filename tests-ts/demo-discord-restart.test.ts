/**
 * A demo with its people (3.3), over a restart on its folder: the same people, and what was done to
 * them. The first day in it is that of `scripts/smoke.mjs`, whose browser is used here too.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoServers, PRETEND_ROLES, pretendPeople } from '../server/demo.js';
import { bringBack, MORE_MEMBERS } from '../server/discord/demo.js';
import type { RecordsView } from '../server/contracts.js';
import type { PersonAnswer, StateAnswer as AnyState } from '../server/http/answers.js';
import { createApp, type AppOptions } from '../server/main.js';

vi.setConfig({ testTimeout: 120_000 });

type StateAnswer = Extract<AnyState, { unchanged: false }>;

const SMOKE = join(import.meta.dirname, '../scripts/smoke.mjs');
const { browser } = (await import(SMOKE)) as {
  browser(base: string): {
    // The answers are looked at as what the test expects them to be.
    ask<T>(method: string, path: string, body?: unknown): Promise<T>;
  };
};
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), 'jellyport-demo-'));
  cleanups.push(() => rmSync(made, { recursive: true, force: true }));
  mkdirSync(join(made, 'client'));
  writeFileSync(join(made, 'client/index.html'), '<script type="module" src="/app.js"></script>');
  writeFileSync(join(made, 'client/app.js'), 'export {};');
  return made;
};

/** A demo with its owner signed in, both servers and Discord read. */
async function demo(at: string, options: AppOptions = {}) {
  const app = await createApp({
    demo: true,
    dataDir: join(at, 'data'),
    staticDir: join(at, 'client'),
    secureCookie: false,
    allowedHosts: [],
    log: () => {},
    ...options,
  });
  let open = true;
  const close = async () => {
    if (open) await app.close();
    open = false;
  };
  cleanups.push(close);
  const began = new Date().toISOString();
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const { ask } = browser(url);
  await ask('GET', '/api/session');
  await ask('POST', '/api/login', { name: 'admin', password: 'demo-jellyport' });
  const state = () => ask<StateAnswer>('GET', '/api/state');
  await ask('POST', '/api/refresh');
  await vi.waitFor(
    async () => {
      for (const { last_read_at } of Object.values((await state()).services))
        expect(last_read_at! >= began).toBe(true);
    },
    { timeout: 20_000, interval: 50 },
  );
  const page = async (name: string) => {
    const { id } = (await state()).people.find((one) => one.name === name && one.in_discord)!;
    return ask<PersonAnswer>('GET', `/api/people/${id}`);
  };
  return { ask, state, page, close, url };
}
type Demo = Awaited<ReturnType<typeof demo>>;

/** Everybody as the owner sees them, with what is asked, offered, done and remembered. */
async function everybody({ ask, state }: Demo) {
  const { people, needs } = await state();
  const pages = [];
  for (const { id } of people) pages.push(await ask<PersonAnswer>('GET', `/api/people/${id}`));
  // The nightly file of a demo is made anew at each start, and an offer to copy names its time.
  return JSON.parse(
    JSON.stringify({ people, needs, pages }, (key, value) =>
      key === 'history_at' ? 'TIME' : value,
    ),
  ) as { people: typeof people; needs: typeof needs; pages: typeof pages };
}

describe('a demo', () => {
  it('has the people, roles and plans of the pretend world, read by the real readings', async () => {
    const { state } = await demo(folder());
    const { people } = await state();
    const inside = [...pretendPeople(40), ...MORE_MEMBERS].filter(({ in_server }) => in_server);
    const shown = new Map(people.filter((one) => one.in_discord).map((one) => [one.name, one]));
    for (const { username, roles } of inside) {
      const plans = (['galleon', 'brigantine', 'sloop'] as const).filter((r) => roles.includes(r));
      // The app does not choose between the roles of two plans, so they give nothing.
      const qualifies = plans.length === 1 && roles.includes('verified') && roles.includes('tos');
      const one = shown.get(username);
      // Somebody with neither plan nor account does not have to be shown.
      if (!one) expect([username, plans]).toEqual([username, []]);
      else expect([username, one.qualifies]).toEqual([username, qualifies]);
      if (one && qualifies) expect(one.plan).toBe(PRETEND_ROLES[plans[0]!]);
    }
  });

  it('shows the same people after a restart, and keeps what was done', async () => {
    const at = folder();
    const first = await demo(at);
    const child = spawn(process.execPath, [SMOKE, first.url], { stdio: 'ignore' });
    cleanups.push(() => child.kill('SIGKILL'));
    expect(await new Promise((resolve) => child.on('close', resolve))).toBe(0);
    const { ask } = browser(first.url);
    await ask('GET', '/api/session');
    await ask('POST', '/api/login', { name: 'admin', password: 'demo-jellyport' });
    await ask('POST', '/api/refresh');
    const before = await everybody({ ...first, ask, state: () => ask('GET', '/api/state') });
    const accounts = before.people.flatMap((one) => one.accounts);
    expect(accounts.some((one) => one.server === 'jellyfin' && !one.is_on)).toBe(true);
    await first.close();
    const files = readdirSync(join(at, 'data')).sort();
    for (let round = 0; round < 2; round++) {
      const again = await demo(at);
      expect(await everybody(again)).toEqual(before);
      await again.close();
      expect(readdirSync(join(at, 'data')).sort()).toEqual(files);
    }
  });

  it('finishes a last copy after a restart that it was waiting through', async () => {
    const at = folder();
    const first = await demo(at);
    const tap = async (t: Demo, action: string, body: object) => {
      const { person } = await t.page('juniper');
      const request = { seen: person.seen, request_id: randomUUID(), ...body };
      return t.ask<{ id: number }>('POST', `/api/people/${person.id}/${action}`, request);
    };
    const work = async (t: Demo, id: number, state: string) =>
      vi.waitFor(
        async () => {
          const found = (await t.page('juniper')).work.find((one) => one.id === id);
          expect(found?.state).toBe(state);
        },
        { timeout: 20_000, interval: 50 },
      );
    const { seen, same_name } = await first.ask<{
      seen: string;
      same_name: { account: { id: number; name: string }; person_id: number; slot: number }[];
    }>('GET', '/api/matches');
    const links = same_name
      .filter(({ account }) => account.name === 'juniper')
      .map(({ account, person_id, slot }) => ({ account: account.id, person_id, slot }));
    expect(links).toHaveLength(2);
    await first.ask('POST', '/api/matches/accept', { seen, links });
    const { accounts } = (await first.page('juniper')).person;
    const idOn = (server: string) => accounts.find((one) => one.server === server)!.id;
    const pairs = [{ emby: idOn('emby'), jellyfin: idOn('jellyfin') }];
    await work(first, (await tap(first, 'move', { pairs })).id, 'done');
    const { id } = await tap(first, 'end-emby', { pairs });
    await work(first, id, 'waiting');
    await first.close();

    const again = await demo(at);
    expect(
      (await again.page('juniper')).person.accounts.find((one) => one.server === 'emby'),
    ).toMatchObject({ is_on: false });
    await again.ask('POST', '/api/refresh');
    await work(again, id, 'done');
  });

  it('starts observe-only as well, on a new folder and on its own', async () => {
    const at = folder();
    for (let round = 0; round < 2; round++) {
      const { state, close } = await demo(at, { observeOnly: true });
      expect((await state()).people.length).toBeGreaterThan(40);
      await close();
    }
  });
});

describe('the pretend servers of a demo that starts again', () => {
  it('get back what was copied, but not what cannot be matched', () => {
    const servers = new DemoServers();
    const { emby, jellyfin } = servers;
    const by = (server: typeof emby, name: string) =>
      [...server.accounts.values()].find((one) => one.name === name)!;
    const from = by(emby, 'juniper');
    const to = by(jellyfin, 'juniper');
    const own = structuredClone([...to.marks]);
    const row = (copied: boolean) =>
      ({
        accounts: [
          {
            server: 'jellyfin',
            account_id: to.id,
            name: 'juniper',
            is_on: true,
            copied_from: copied ? { account_id: from.id } : null,
          },
        ],
        work: [],
      }) as unknown as Pick<RecordsView, 'accounts' | 'work'>;
    bringBack(servers, row(false));
    expect([...to.marks]).toEqual(own);
    bringBack(servers, row(true));
    const names = (server: typeof emby, ids: Iterable<string>) =>
      new Set([...ids].map((id) => server.titles.find((title) => title.Id === id)!.Name));
    const twiceOrNever = [...names(emby, from.marks.keys())].filter(
      (name) => jellyfin.titles.filter((title) => title.Name === name).length !== 1,
    );
    expect(twiceOrNever).toHaveLength(2);
    expect(names(jellyfin, to.marks.keys())).toEqual(
      new Set([...names(emby, from.marks.keys())].filter((name) => !twiceOrNever.includes(name!))),
    );
  });
});
