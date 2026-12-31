import { existsSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// `npm run dev` runs this first. A checkout's `data` folder can hold the owner's real
// database, so development must name another folder in the environment itself: a value
// that is only in `.env` does not count, because this check does not read that file.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function linkTarget(path) {
  try {
    return readlinkSync(path);
  } catch (error) {
    if (['EINVAL', 'ENOENT', 'ENOTDIR'].includes(error.code)) return undefined;
    throw error;
  }
}
/** The system's own spelling of the part that exists, then the part that does not exist yet. */
function canonical(path) {
  if (existsSync(path)) return realpathSync.native(path);
  return dirname(path) === path ? path : join(canonical(dirname(path)), basename(path));
}
/** Walk the path as the system does: follow each link, even to a missing target, before `..`. */
function real(path) {
  const start = isAbsolute(path) ? path : process.cwd() + sep + path;
  let at = parse(start).root;
  const parts = start.slice(at.length).split(sep);
  for (let links = 0; parts.length;) {
    const part = parts.shift();
    if (part === '' || part === '.') continue;
    if (part === '..') {
      at = dirname(at);
      continue;
    }
    const next = join(at, part);
    const target = linkTarget(next);
    if (target === undefined) {
      at = next;
      continue;
    }
    if (++links > 40) throw new Error('Too many links in JELLYPORT_DATA_DIR.');
    if (isAbsolute(target)) at = parse(target).root;
    parts.unshift(...target.split(sep));
  }
  return canonical(at);
}
const fold = (path) => path.toLowerCase();
const inside = (path, folder) =>
  fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + sep);

/** True for the `data` folder of this checkout or any other, and for everything in it. */
function checkoutData(path) {
  for (let at = path; dirname(at) !== at; at = dirname(at))
    if (fold(basename(at)) === 'data' && existsSync(join(dirname(at), '.git'))) return true;
  return false;
}

const named = process.env.JELLYPORT_DATA_DIR;
// When this is on, dotenv replaces the checked value with the one in `.env`. The first name
// wins and the listed words mean off, as in dotenv itself.
const override = process.env.DOTENV_OVERRIDE ?? process.env.DOTENV_CONFIG_OVERRIDE ?? '';
const overridden = !['false', '0', 'no', 'off', ''].includes(override.toLowerCase());
const own = join(root, 'data');
// The value may be used as it is or shortened as text first; the two can differ after a link.
const paths = named ? [resolve(named), real(resolve(named)), real(named)] : [];
if (
  !named?.trim() ||
  overridden ||
  paths.some((path) => inside(path, own) || inside(path, real(own)) || checkoutData(path))
) {
  console.error(
    'npm run dev refused to start. Set JELLYPORT_DATA_DIR in the environment, not in .env, to a separate folder that is not the data folder of a checkout, and do not set DOTENV_OVERRIDE.',
  );
  process.exit(1);
}
