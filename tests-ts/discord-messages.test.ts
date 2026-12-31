import { expect, it } from 'vitest';
import type { Login } from '../server/contracts.js';
import { embyOffMessage, loginMessage } from '../server/discord/messages.js';

const login = (name = 'firstmate', password = 'aBC23Def45GH') =>
  ({ name, password }) as unknown as Login;
const URL = 'https://watch.example.test/a_b_c';

it('says how to sign in, with the address as it was set', () => {
  expect(loginMessage(login(), URL)).toBe(
    'Your Jellyfin account is ready.\n\n' +
      `Server: ${URL}\nUsername: firstmate\nPassword: aBC23Def45GH\n\n` +
      'Keep these credentials private. You can change your password in Jellyfin.',
  );
  expect(embyOffMessage('firstmate', URL)).toBe(
    `Your Emby access is now off. Sign in to Jellyfin as firstmate.\n\nServer: ${URL}`,
  );
});

it('holds no address and says so when none is set', () => {
  for (const none of [null, ''])
    for (const text of [loginMessage(login(), none), embyOffMessage('firstmate', none)]) {
      expect(text).toContain('Server: no address is set yet.');
      expect(text).not.toMatch(/https?:|:\/\/|\w\.\w|localhost|:\d/);
    }
});

it('puts names and passwords in literally and escapes them for Discord', () => {
  const text = loginMessage(login("$&$'{password}", '{username}$1'), null);
  expect(text).toContain("Username: $&$'{password}\n");
  expect(text).toContain('Password: {username}$1\n');
  const marked = loginMessage(login('[mate](https://other.example.test)', 'pass`**'), null);
  expect(marked).toContain('\\[mate');
  expect(marked).toContain('pass\\`\\*\\*');
  expect(embyOffMessage('**mate**', null)).toContain('\\*\\*mate\\*\\*');
});

it.each([
  'watch.example.test',
  'https:watch.example.test',
  'ftp://watch.example.test',
  'https://admin:synthetic@watch.example.test',
  'https://watch.example.test>@everyone',
  'https://watch.example.test/a b',
  'https://watch.example.test/\n',
  'https://watch.example.test/' + 'x'.repeat(1000),
])('refuses the address %j without repeating it', (address) => {
  for (const write of [
    () => loginMessage(login(), address),
    () => embyOffMessage('firstmate', address),
  ])
    expect(write).toThrow(/^unexpected$/);
});

it('refuses control characters and a text that is too long', () => {
  for (const write of [
    () => loginMessage(login('mate\nPassword: other'), null),
    () => loginMessage(login('mate', 'pass\u0000'), null),
    () => loginMessage(login('_'.repeat(257)), null),
    () => embyOffMessage('mate\nServer: other', null),
    () => embyOffMessage('', null),
    () => embyOffMessage('x'.repeat(2000), null),
  ])
    expect(write).toThrow(/^unexpected$/);
});
