/**
 * Which folder on Emby is which on Jellyfin (decisions B and E of
 * docs/rewrite/design/04-architecture.md). Pure: it is handed both folder lists as they were read.
 */
import { posix } from 'node:path';
import { ServiceError } from './errors.js';
import type { FolderPair } from './http/answers.js';
import { nameKey } from './identity.js';
import { isObject } from './media.js';

interface Folder {
  type: string;
  roots: string[];
  byLeaf: Map<string, string | undefined>;
}
const unavailable = () =>
  new ServiceError('Could not compare library folders. Verify both media connections.');
const normalize = (path: string) =>
  posix.normalize(path.trim().normalize('NFC').replaceAll('\\', '/')).replace(/\/$/, '') || '/';

// Never project URLs, network credentials, drive roots or the rest of a virtual
// folder response (which may include network shares and provider configuration).
function localRoot(value: unknown, secrets: readonly string[]) {
  if (
    typeof value !== 'string' ||
    value.length >= 1024 ||
    value !== value.trim() ||
    /[\x00-\x1f\x7f@?#%=]/.test(value) ||
    secrets.some((secret) => value.includes(secret))
  )
    return;
  const path = value.replaceAll('\\', '/');
  if (
    !/^(?:[A-Za-z]:)?\/[^/]/.test(path) ||
    path.includes('//') ||
    path.replace(/^[A-Za-z]:/, '').includes(':') ||
    path.split('/').some((segment) => segment === '.' || segment === '..')
  )
    return;
  return normalize(path);
}

function folders(data: unknown, secrets: readonly string[]) {
  if (!Array.isArray(data) || data.length > 256) throw unavailable();
  const unique = new Map<string, Folder | undefined>();
  const roots: string[] = [];
  let count = 0;
  for (const folder of data) {
    if (
      !isObject(folder) ||
      typeof folder.Name !== 'string' ||
      folder.Name.length > 256 ||
      (folder.CollectionType != null &&
        (typeof folder.CollectionType !== 'string' || folder.CollectionType.length > 64))
    )
      throw unavailable();
    const locations = folder.Locations ?? [];
    if (!Array.isArray(locations) || (count += locations.length) > 512) throw unavailable();
    const name = nameKey(folder.Name.trim().normalize('NFC'));
    const paths = locations
      .map((path: unknown) => localRoot(path, secrets))
      .filter((p): p is string => !!p);
    roots.push(...paths);
    // Don't narrow a multi-root library to one apparent match after filtering.
    if (!name || unique.has(name) || !paths.length || paths.length !== locations.length) {
      unique.set(name, undefined);
      continue;
    }
    const byLeaf = new Map<string, string | undefined>();
    for (const path of paths) {
      const leaf = nameKey(posix.basename(path));
      byLeaf.set(leaf, byLeaf.has(leaf) ? undefined : path);
    }
    unique.set(name, {
      type: nameKey(String(folder.CollectionType ?? '').trim()),
      roots: paths,
      byLeaf,
    });
  }
  return { unique, roots };
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/') || a === '/' || b === '/';
}

// Only pair uniquely named libraries of compatible type. A multi-root library
// additionally needs a unique matching final folder on each side, never position.
// A path that contains one of the `secrets` is left out; `known` pairs are not proposed again.
export function proposePaths(
  emby: unknown,
  jellyfin: unknown,
  secrets: readonly string[],
  known: readonly FolderPair[],
): FolderPair[] {
  const left = folders(emby, secrets);
  const right = folders(jellyfin, secrets);
  const saved = known.map((row) => ({
    source: normalize(row.source),
    target: normalize(row.target),
  }));
  const proposals: FolderPair[] = [];
  for (const [name, from] of left.unique) {
    const to = right.unique.get(name);
    if (!from || !to || (from.type && to.type && from.type !== to.type)) continue;
    for (const source of from.roots) {
      if (saved.length + proposals.length >= 20) return proposals;
      let target: string | undefined = to.roots[0];
      if (from.roots.length > 1 || to.roots.length > 1) {
        const leaf = nameKey(posix.basename(source));
        if (!from.byLeaf.get(leaf)) continue;
        target = to.byLeaf.get(leaf);
      }
      if (
        !target ||
        source === target ||
        left.roots.filter((path) => overlaps(path, source)).length !== 1 ||
        right.roots.filter((path) => overlaps(path, target)).length !== 1 ||
        saved.some((row) => overlaps(source, row.source) || overlaps(target, row.target))
      )
        continue;
      proposals.push({ source, target });
    }
  }
  return proposals;
}
