/**
 * Runs once around the whole run (`globalSetup` in `vitest.config.ts`). It makes the folder where
 * `no-outside.cjs` writes each attempt to leave this machine, a file for each test file, and reads
 * it as the last thing this process does: whatever was tried, and whenever, fails the run.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    outside: string;
  }
}

/** What was tried (`+`) and not taken by a test of the guard itself (`-`). */
function attempts(path: string): string[] {
  const open: string[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const what = line.slice(1);
    if (line.startsWith('+')) open.push(what);
    else if (line && open.includes(what)) open.splice(open.indexOf(what), 1);
  }
  return [...new Set(open)];
}

export default function setup(project: TestProject) {
  const folder = mkdtempSync(join(tmpdir(), 'jellyport-outside-'));
  project.provide('outside', folder);
  process.once('exit', () => {
    for (const name of readdirSync(folder)) {
      const what = attempts(join(folder, name));
      if (!what.length) continue;
      process.exitCode = 1;
      process.stderr.write(
        `\nA test tried to leave this machine: ${decodeURIComponent(name)}: ${what.join(', ')}\n`,
      );
    }
    rmSync(folder, { recursive: true, force: true });
  });
}
