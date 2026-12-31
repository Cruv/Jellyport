/**
 * Proves that a fresh start, which is no demo, waits for its owner and lets nobody else in:
 * `node scripts/smoke-setup.mjs <address> [--secure-cookie]`. It pairs nothing and asks for no
 * media server: the one address it sends is refused before anybody is asked.
 */
import assert from 'node:assert/strict';
import {
  browser,
  checkCookie,
  checkPage,
  checkSignedOut,
  fits,
  isMain,
  localAddress,
  untilHealthy,
} from './smoke.mjs';

async function smokeSetup(base, secure_cookie) {
  await untilHealthy(base);
  await checkPage(base);
  await checkSignedOut(base);

  const { send, ask, withoutToken } = browser(base);
  const { status, cookies, body: session } = await send('GET', '/api/session');
  assert.equal(status, 200);
  const { token, ...rest } = session;
  assert.equal(typeof token, 'string');
  // Nobody is signed in, so nothing is said about the build either.
  const nobody = { signed_in: false, demo: false, setup: 'needed', carried: null };
  const names = Object.keys({ ...nobody, build_revision: null }).join(', ');
  const told = `What a visitor is told is not as it must be: ${names}.`;
  fits(rest, { ...nobody, build_revision: null }, told);

  // Until Jellyfin is paired the owner may come over plain HTTP from the same network. With secure
  // cookies on, that needs a cookie of its own, for the interface alone.
  checkCookie(
    cookies,
    secure_cookie ? 'jellyport_setup_session' : 'jellyport_session',
    secure_cookie ? { secure: false, path: '/api' } : { secure: false, path: '/' },
  );
  assert.equal(cookies.length, 1, 'The cookie of a signed-in owner must not be set yet.');
  const again = await ask('GET', '/api/session');
  assert(again.token === token, 'A browser must keep its session through the setup.');
  await ask('GET', '/api/setup');

  const demo = await send('POST', '/api/login', { name: 'admin', password: 'demo-jellyport' });
  assert.equal(demo.status, 403, 'The demo sign-in must not work here.');
  const { signed_in } = await ask('GET', '/api/session');
  fits(signed_in, false, 'signed_in must still be false after the demo sign-in.');

  withoutToken();
  const connection = { url: 'http://127.0.0.1:9', key: 'invented-key' };
  const connect = await send('POST', '/api/setup/connect', connection);
  assert.equal(connect.status, 403, 'Pairing needs the token of the session.');

  const cookie = secure_cookie ? 'a cookie of its own beside secure cookies' : 'the usual cookie';
  console.log(
    `Setup smoke passed: the page and its policy, a session for every route, ${cookie}, the token for pairing, and no demo sign-in.`,
  );
}

if (isMain(import.meta.url))
  await smokeSetup(localAddress(process.argv[2]), process.argv.includes('--secure-cookie'));
