import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openRecords } from '../server/db/index.js';

/** What happens at a moment that no test can wait for. The records use these three functions. */
const during = vi.hoisted(() => ({
  write: null as ((path: string, content: string) => void) | null,
  place: null as (() => void) | null,
  link: null as (() => void) | null,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    writeFileSync: (path: string, content: string, options: object) => {
      if (content.length === 43) during.write?.(path, content);
      fs.writeFileSync(path, content, options);
    },
    linkSync: (from: string, to: string) => {
      during.place?.();
      during.link?.();
      fs.linkSync(from, to);
    },
    renameSync: (from: string, to: string) => {
      if (to.endsWith('.key')) during.place?.();
      fs.renameSync(from, to);
    },
  };
});
const { writeFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');

const OTHER = Buffer.alloc(32, 9).toString('base64url');
let folder: string;
let key: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'jellyport-new-key-'));
  key = join(folder, 'jellyport-1.key');
});
afterEach(() => {
  Object.assign(during, { write: null, place: null, link: null });
  rmSync(folder, { recursive: true, force: true });
});
async function start() {
  const records = await openRecords({ data_dir: folder, observe_only: false });
  const found = records.setting('first_start').code;
  records.close();
  return found;
}

it('is never in its place half written', async () => {
  during.write = (path, content) => {
    during.write = null;
    writeFileSync(path, content.slice(0, 20));
    throw new Error('stopped while writing');
  };
  await expect(start()).rejects.toThrow('stopped while writing');
  expect(readdirSync(folder)).not.toContain('jellyport-1.key');
  expect(await start()).toBe('new_installation');
});

it('never replaces the key that another start wrote meanwhile', async () => {
  during.place = () => writeFileSync(key, OTHER);
  expect(await start()).toBe('new_installation');
  expect(readFileSync(key, 'utf8')).toBe(OTHER);
  during.place = null;
  expect(await start()).toBe('new_installation');
  expect(readdirSync(folder).sort()).toEqual([
    'jellyport-1.db',
    'jellyport-1.key',
    'jellyport-1.lock',
  ]);
});

it('is put in its place on a volume that cannot link too', async () => {
  during.link = () => {
    throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
  };
  expect(await start()).toBe('new_installation');
  expect(readFileSync(key, 'utf8')).toHaveLength(43);
  expect(readdirSync(folder).sort()).toEqual([
    'jellyport-1.db',
    'jellyport-1.key',
    'jellyport-1.lock',
  ]);
});
