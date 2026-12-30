// The guard of `tests-ts/fixtures/no-outside.cjs`: nothing a test does leaves this machine.
import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { connect } from 'node:net';
import { expect, it } from 'vitest';

const notes = () => (globalThis as { __jellyportOutside?: string[] }).__jellyportOutside;
/** What was tried, taken away so that the test itself does not fail for it. */
const tried = () => notes()!.splice(0);

it('is there before anything is tried', () => {
  expect(Array.isArray(notes())).toBe(true);
});

it('answers a name that is not this machine as unknown, and notes it', async () => {
  expect(Array.isArray(notes())).toBe(true);
  await expect(lookup('nobody.invalid')).rejects.toMatchObject({ code: 'ENOTFOUND' });
  await expect(fetch('http://nobody.invalid/')).rejects.toThrow();
  expect(new Set(tried())).toEqual(new Set(['lookup nobody.invalid']));
});

it('does not connect to an address that is not this machine', async () => {
  expect(Array.isArray(notes())).toBe(true);
  const code = await new Promise((resolve) =>
    connect(9, '192.0.2.1').on('error', (error: NodeJS.ErrnoException) => resolve(error.code)),
  );
  expect(code).toBe('ENOTFOUND');
  expect(tried()).toEqual(['connect 192.0.2.1']);
});

it('lets this machine through', async () => {
  await expect(lookup('localhost')).resolves.toMatchObject({ family: expect.any(Number) });
  expect(tried()).toEqual([]);
});

it('holds in a process that a test starts', () => {
  const script =
    "require('node:dns').lookup('nobody.invalid', (error) => " +
    'console.log(error && error.code, globalThis.__jellyportOutside.join()))';
  expect(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim()).toBe(
    'ENOTFOUND lookup nobody.invalid',
  );
});
