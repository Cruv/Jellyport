// Loaded into the backup helper and its workers, and into those of the app, by `scenario.ts`: other
// processes, for which it would otherwise not be later. How much later it is stands in the file that
// is named after the question mark. What these processes write to their output is kept beside it, for
// the search for secrets, because nobody reads it otherwise.
import { appendFileSync, readFileSync } from 'node:fs';

const file = decodeURIComponent(new URL(import.meta.url).search.slice(1));
const RealDate = Date;
let shift = 0;
let read_at = -Infinity;
function later() {
  if (performance.now() - read_at > 20) {
    read_at = performance.now();
    try {
      shift = Number(readFileSync(file, 'utf8')) || 0;
    } catch {
      // The world has ended, and this process will at once.
    }
  }
  return RealDate.now() + shift;
}
for (const out of [process.stdout, process.stderr]) {
  const { write } = out;
  out.write = function (what, ...rest) {
    try {
      appendFileSync(`${file}.said`, typeof what === 'string' ? what : Buffer.from(what));
    } catch {
      // The world has ended.
    }
    return write.call(this, what, ...rest);
  };
}
globalThis.Date = class Date extends RealDate {
  constructor(...given) {
    super(...(given.length ? given : [later()]));
  }
  static now() {
    return later();
  }
};
