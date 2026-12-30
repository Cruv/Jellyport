import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import staticFiles from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { JellyfinAuthentication } from './jellyfin-auth.js';
import type { ClientFactory } from './media.js';

// WebKit injects "text-overflow:inherit" on native selects. Allow just that declaration.
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-hashes' 'sha256-3oFxofzq3N//6J8H86e9ul4WT2OkJrtonB66gn/TLJw='; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** Only `staticDir` has an effect until the new application is joined; the rest are ignored. */
export interface CreateAppOptions {
  demoPassword?: string;
  dataDir?: string;
  demo?: boolean;
  secureCookie?: boolean;
  clientFactory?: ClientFactory;
  staticDir?: string;
  authClient?: JellyfinAuthentication;
  allowedHosts?: string[];
}
export type JellyportApp = FastifyInstance;

/** Stub for the rewrite: health and the interface only. It opens no data folder or connection. */
export async function createApp(options: CreateAppOptions = {}): Promise<JellyportApp> {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (_request, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': CSP,
    });
  });
  app.get('/health', async () => ({ status: 'ok' }));
  const staticDir = resolve(options.staticDir ?? 'dist/client');
  if (existsSync(resolve(staticDir, 'index.html'))) {
    await app.register(staticFiles, { root: staticDir, index: false });
    app.get('/', (_request, reply) => reply.sendFile('index.html'));
  } else {
    app.get('/', (_request, reply) =>
      reply.code(503).send({
        detail:
          'Build the React interface with npm run build, or use npm run dev:ui during development.',
      }),
    );
  }
  await app.ready();
  return app;
}
