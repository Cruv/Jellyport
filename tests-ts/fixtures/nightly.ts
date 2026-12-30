// Stand-ins for the five arguments that the two nightly classes get (`NightlyInputs`). The real ones
// come from the records and the engine.
import type { Connected, FileId, NightlyInputs, SavedState } from '../../server/contracts.js';
import type { MediaServer, Secret, ServerId, TimeOfDay } from '../../server/http/answers.js';

/** One saved value that outlives the class, as a row in `saved_state` does. */
export interface MemoryState<T> extends SavedState<T> {
  /** What a restart would read. */
  saved(): T;
  /** Makes a save fail, as a full disk does. */
  refuse: ((state: T) => boolean) | null;
}
export function memoryState<T>(): MemoryState<T> {
  let text: string | null = null;
  return {
    refuse: null,
    load: () => (text === null ? null : (JSON.parse(text) as T)),
    save(state) {
      if (this.refuse?.(state)) throw new Error('synthetic-private-storage-failure');
      text = JSON.stringify(state);
    },
    saved() {
      if (text === null) throw new Error('Nothing was saved.');
      return JSON.parse(text) as T;
    },
  };
}

export interface NightlyWorld<S extends MediaServer> {
  connection: Connected<S> | null;
  at: TimeOfDay;
  keep: number;
  in_use: Set<FileId>;
  observe_only: boolean;
}
export function nightlyWorld<S extends MediaServer>(
  connection: { url: string; key: string; server_id: string },
  options: { at?: TimeOfDay; observe_only?: boolean } = {},
): NightlyWorld<S> {
  return {
    connection: {
      state: 'connected',
      url: connection.url,
      key: connection.key as Secret,
      server_id: connection.server_id as ServerId<S>,
    },
    at: options.at ?? { hour: 3, minute: 0 },
    keep: 7,
    in_use: new Set(),
    observe_only: options.observe_only ?? false,
  };
}
export const nightlyInputs = <S extends MediaServer, T>(
  world: NightlyWorld<S>,
  state: SavedState<T>,
): NightlyInputs<S, T> => ({
  state,
  connection: () => world.connection,
  schedule: () => ({ at: world.at, keep: world.keep }),
  in_use: () => world.in_use,
  observe_only: world.observe_only,
});
