import { posix } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ServiceError } from './errors.js';
import { nameKey } from './identity.js';
import { normalizeJellyfinUrl } from './jellyfin-auth.js';
import { abortable, isObject, type MediaAPI, type MediaKind } from './media.js';
import { WindowLimiter } from './security.js';
import type { Service } from './service.js';
import { SECRET_FIELDS } from './settings.js';
import type { PathMapping, Settings } from './types.js';

interface WorkflowRead {
  signal: AbortSignal;
  guard: () => void;
  fail: (error: unknown) => never;
  dispose: () => void;
}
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
function localRoot(value: unknown, secrets: string[]) {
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

function folders(data: unknown, secrets: string[]) {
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
export function proposePaths(emby: unknown, jellyfin: unknown, settings: Settings): PathMapping[] {
  const secrets = SECRET_FIELDS.map((field) => settings[field]).filter(Boolean);
  const left = folders(emby, secrets);
  const right = folders(jellyfin, secrets);
  const saved = settings.path_mappings.map((row) => ({
    source: normalize(row.source),
    target: normalize(row.target),
  }));
  const proposals: PathMapping[] = [];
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

const route = '/api/setup/path-mappings';
export function registerSetupPaths(
  app: FastifyInstance,
  service: Service,
  workflowRequest: (request: FastifyRequest, reply: FastifyReply, timeout: number) => WorkflowRead,
) {
  const limiter = new WindowLimiter(20, 60_000);
  app.addHook('onClose', async () => limiter.clear());
  app.get(route, async (request, reply) => {
    if (!limiter.allow(request.ip))
      return reply.header('Retry-After', '60').code(429).send({
        detail: 'Wait a minute before comparing the libraries again.',
      });
    const read = workflowRequest(request, reply, 10_000);
    const stop = new AbortController();
    const signal = AbortSignal.any([read.signal, stop.signal]);
    const clients: MediaAPI[] = [];
    try {
      const settings = service.store.settings();
      const kinds = ['emby', 'jellyfin'] as const;
      if (kinds.some((kind) => !settings[`${kind}_url`] || !settings[`${kind}_api_key`]))
        throw new ServiceError('Connect Emby and Jellyfin before comparing libraries.');
      const expected = (kind: MediaKind) => {
        const identity = service.store.serverIdentity(kind);
        if (service.demo) return 'demo-' + kind;
        if (!identity || identity.address !== normalizeJellyfinUrl(settings[`${kind}_url`]))
          throw new ServiceError('Verify both media server connections before comparing folders.');
        return identity.id;
      };
      // Require established IDs. This read-only helper may not bind a legacy
      // server, change settings, crawl media or follow an upstream location.
      const pinned = kinds.map(expected);
      try {
        read.guard();
        for (const kind of kinds) clients.push(service.client(settings, kind));
        const verify = async () => {
          const info = await Promise.all(
            clients.map((client) => abortable(client.systemInfo({ signal, retry: false }), signal)),
          );
          read.guard();
          if (kinds.some((kind, i) => expected(kind) !== pinned[i] || info[i]!.Id !== pinned[i]))
            throw unavailable();
        };
        await verify();
        const [emby, jellyfin] = await Promise.all(
          clients.map((client) => {
            if (!client.libraryFolders) throw unavailable();
            return abortable(client.libraryFolders(signal), signal);
          }),
        );
        await verify();
        return { proposals: proposePaths(emby, jellyfin, settings) };
      } catch {
        // No provider text, response bodies or configuration in the error.
        throw unavailable();
      }
    } catch (error) {
      return read.fail(error);
    } finally {
      stop.abort();
      for (const client of clients) void client.close().catch(() => {});
      read.dispose();
    }
  });
}
