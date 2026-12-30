/**
 * Runs before every test file (`vitest.config.ts`). It loads `no-outside.cjs`, so that nothing a
 * test does can leave this machine, hands the same to every process a test starts, and fails the
 * test during which something was tried.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';

const stub = fileURLToPath(new URL('./no-outside.cjs', import.meta.url));
createRequire(import.meta.url)(stub);

const preload = `--require ${JSON.stringify(stub)}`;
if (!process.env.NODE_OPTIONS?.includes(preload))
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ');

afterEach(() => {
  const tried = (globalThis as { __jellyportOutside?: string[] }).__jellyportOutside ?? [];
  const what = [...new Set(tried.splice(0))];
  if (what.length) throw new Error(`A test tried to leave this machine: ${what.join(', ')}`);
});
