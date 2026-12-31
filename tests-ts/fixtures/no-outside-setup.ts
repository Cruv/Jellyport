/**
 * Runs before every test file (`vitest.config.ts`). It loads `no-outside.cjs`, so that nothing a
 * test does can leave this machine, hands the same to everything a test starts, and fails the test
 * during which something was tried, in this process or in one that the test started.
 *
 * Both checks are registered before any hook of the test file, so they run after all of them. What
 * comes later still, or is hidden by a test that may fail or is tried again, fails the run
 * (`no-outside-run.ts`).
 */
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { beforeAll, beforeEach, expect, inject } from 'vitest';

declare global {
  var __jellyportOutside: {
    log: string | undefined;
    read: number;
    take(): string[];
    takeExpected(): string[];
    addTo<T extends object>(env: T): T;
  };
}

createRequire(import.meta.url)('./no-outside.cjs');

const outside = globalThis.__jellyportOutside;
const file = relative(process.cwd(), expect.getState().testPath!);
outside.log = join(inject('outside'), encodeURIComponent(file));
// The file has been run before while Vitest watches.
outside.read = statSync(outside.log, { throwIfNoEntry: false })?.size ?? 0;
outside.addTo(process.env);

function check() {
  const what = [...new Set(outside.take())];
  if (what.length) throw new Error(`A test tried to leave this machine: ${what.join(', ')}`);
}
beforeEach((test) => test.onTestFinished(check));
beforeAll(() => check);
