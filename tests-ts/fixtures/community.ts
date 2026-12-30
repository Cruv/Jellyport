/**
 * The whole app in the test world: real sign-in, the local Discord gateway, both media servers and
 * an empty data folder. The world itself is in `world.ts`.
 *
 * Until task 3.2 `createApp` is a stub that opens nothing. What is given to it here are the options
 * that `server/contracts.ts` names.
 */
import type { CreateAppOptions, RunningApp } from '../../server/contracts.js';
import { createApp } from '../../server/main.js';
import { startWorld, type WorldOptions } from './world.js';

export async function startCommunity(
  options: WorldOptions & {
    /** Added to the options of the app, for example `observeOnly`. */
    readonly app?: CreateAppOptions;
    readonly createApp?: (options: CreateAppOptions) => Promise<RunningApp>;
  } = {},
) {
  const world = await startWorld(options);
  try {
    let url = '';
    const app = await world.join(async () => {
      const made = await (options.createApp ?? createApp)({
        demo: false,
        dataDir: world.folders.data,
        secureCookie: false,
        allowedHosts: ['127.0.0.1'],
        clientFactory: world.clientFactory,
        authClient: world.authClient,
        ...options.app,
      });
      try {
        url = await made.listen({ host: '127.0.0.1', port: 0 });
      } catch (error) {
        await made.close();
        throw error;
      }
      return made;
    });
    return {
      world,
      /** `restart` starts it again on the same data folder. */
      app,
      /** Its address. A restarted app has another one. */
      get url() {
        return url;
      },
      close: () => world.close(),
    };
  } catch (error) {
    await world.close().catch(() => {});
    throw error;
  }
}
export type Community = Awaited<ReturnType<typeof startCommunity>>;
