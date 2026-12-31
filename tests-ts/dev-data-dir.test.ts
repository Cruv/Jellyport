import { afterAll, beforeAll, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The script finds its checkout from its own location, so a copy in a temporary
// folder guards that folder. No real checkout's data folder is named here.
let base: string, checkout: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'jellyport-dev-guard-'));
  checkout = join(base, 'checkout');
  for (const folder of ['checkout/data', 'checkout/scripts', 'separate', 'other/.git'])
    mkdirSync(join(base, folder), { recursive: true });
  copyFileSync(
    new URL('../scripts/check-dev-data-dir.mjs', import.meta.url),
    join(checkout, 'scripts/check-dev-data-dir.mjs'),
  );
  symlinkSync(join(checkout, 'data'), join(base, 'link'));
  symlinkSync(join(checkout, 'data', 'later'), join(base, 'dangling'));
  symlinkSync(join('checkout', 'data', 'later'), join(base, 'dangling-relative'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function check(value?: string, extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ['JELLYPORT_DATA_DIR', 'DOTENV_OVERRIDE', 'DOTENV_CONFIG_OVERRIDE'])
    delete env[name];
  if (value !== undefined) env.JELLYPORT_DATA_DIR = value;
  const result = spawnSync(process.execPath, ['scripts/check-dev-data-dir.mjs'], {
    cwd: checkout,
    env: { ...env, ...extra },
    encoding: 'utf8',
  });
  return { status: result.status, stderr: result.stderr };
}
const refused = { status: 1, stderr: expect.stringMatching(/^npm run dev refused to start\./) };
const allowed = { status: 0, stderr: '' };

it.each<[string, () => string | undefined]>([
  ['an unset value', () => undefined],
  ['an empty value', () => ''],
  ['its data folder by relative path', () => './data'],
  ['its data folder by absolute path', () => join(checkout, 'data')],
  ['a trailing slash', () => 'data/'],
  ['other letter case', () => './DATA'],
  ['a folder inside it that does not exist', () => 'data/later'],
  ['a link to it', () => join(base, 'link')],
  ['a link to a missing path inside it', () => join(base, 'dangling')],
  ['a relative link to a missing path inside it', () => join(base, 'dangling-relative')],
  ['a link followed by a parent step', () => `${base}/link/../data`],
  ["another checkout's data folder", () => join(base, 'other', 'data')],
])('refuses %s', (_name, value) => {
  expect(check(value())).toEqual(refused);
  expect(readdirSync(join(checkout, 'data'))).toEqual([]);
});

it('allows a separate folder, whether or not it exists', () => {
  expect(check(join(base, 'separate'))).toEqual(allowed);
  expect(check('../separate/new')).toEqual(allowed);
});

it('refuses an override only when dotenv would act on it', () => {
  const separate = join(base, 'separate');
  for (const name of ['DOTENV_OVERRIDE', 'DOTENV_CONFIG_OVERRIDE']) {
    for (const on of ['true', '1']) expect(check(separate, { [name]: on })).toEqual(refused);
    for (const off of ['false', '0', '']) expect(check(separate, { [name]: off })).toEqual(allowed);
  }
});

it('runs before the development server', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(scripts.dev).toMatch(/^node scripts\/check-dev-data-dir\.mjs && /);
});
