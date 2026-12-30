/**
 * The observe-only start for media servers (J of docs/rewrite/design/04-architecture.md): only
 * reading is possible. The media gate puts both layers around every client it makes. The second is
 * needed because not every request of a client is sure to use the transport it was given: the proof
 * by signing in uses the sign-in client, and the clients of the demo have no transport at all.
 */
import type { FetchTransport, MediaAPI } from './media.js';

export class ObserveOnlyError extends Error {
  constructor() {
    super('observe_only');
    this.name = 'ObserveOnlyError';
  }
}

/** The two methods that change nothing. An unnamed method is a GET, as `fetch` has it. */
export const isRead = (method: string | undefined): boolean =>
  ['GET', 'OPTIONS'].includes((method ?? 'GET').toUpperCase());

export function readOnlyTransport(transport: FetchTransport): FetchTransport {
  return async (url, init) => {
    if (!isRead(init.method)) throw new ObserveOnlyError();
    return transport(url, init);
  };
}

/** What may be called. A method that is not named here is refused, also one that is added later. */
const READS: ReadonlySet<PropertyKey> = new Set<keyof MediaAPI>([
  'close',
  'systemInfo',
  'libraryFolders',
  'users',
  'user',
  'displayPreferences',
  'destinationItems',
  'migrationCapabilities',
]);

export function readOnlyClient(client: MediaAPI): MediaAPI {
  return new Proxy(client, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      if (READS.has(name)) return value.bind(target);
      return async () => {
        throw new ObserveOnlyError();
      };
    },
  });
}
