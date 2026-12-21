import { test, expect, pairAndSignIn } from './first-run-fixtures';
import { expectContainedLayout } from './fixtures';

test('first run picks a Discord server, admin, role, channel and bot by name without saving an unverified token', async ({
  page,
}, info) => {
  await pairAndSignIn(page);
  const guild = '888888888888888888';
  const app = '777777777777777777';
  const secret = 'fictional-setup-token';
  const calls: string[] = [];
  let connected = false;
  await page.route('**/api/discord/setup', async (route) => {
    const body = route.request().postDataJSON();
    expect(body.token === secret).toBe(true);
    calls.push(body.guild_id ? 'details' : 'servers');
    if (body.guild_id) expect(body.guild_id).toBe(guild);
    await route.fulfill({
      json: {
        application_id: app,
        guilds: [{ id: guild, name: 'Example server' }],
        guild_id: body.guild_id,
        roles: body.guild_id
          ? [
              { id: '123456', name: 'Admin' },
              { id: '123457', name: 'Subscriber' },
            ]
          : [],
        channels: body.guild_id ? [{ id: '123458', name: 'announcements' }] : [],
        bots: body.guild_id ? [{ id: '123459', name: 'MEE6' }] : [],
      },
    });
  });
  // Keep bot startup entirely synthetic. The actual discovery route and CSRF
  // checks are exercised separately with a stub Discord transport.
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      const { changes, expected_revisions } = route.request().postDataJSON();
      expect(changes.discord_bot_token === secret).toBe(true);
      delete changes.discord_bot_token;
      expect(changes).toEqual({
        discord_enabled: true,
        discord_guild_id: guild,
        discord_application_id: app,
        discord_admin_role_id: '123456',
        discord_member_role_id: '123457',
        discord_subscription_channel_id: '123458',
        discord_subscription_bot_id: '123459',
      });
      expect(Object.keys(expected_revisions).sort()).toEqual(
        [...Object.keys(changes), 'discord_bot_token'].sort(),
      );
      connected = true;
      return route.fulfill({ json: {} });
    }
    const read = await route.fetch();
    return route.fulfill({
      response: read,
      json: { ...(await read.json()), discord_enabled: connected },
    });
  });
  await page.getByText('Discord · optional').click();
  const form = page.getByRole('form', { name: 'Connect Discord' });
  await form.getByLabel('Bot token').fill(secret);
  await form.getByRole('button', { name: 'Find Discord servers' }).click();
  await form.getByLabel('Discord server').selectOption({ label: 'Example server' });
  await form.getByLabel('Authorized admin role').selectOption({ label: 'Admin' });
  await form.getByLabel('Active membership role').selectOption({ label: 'Subscriber' });
  await form.getByText('Trusted subscription announcements', { exact: false }).click();
  await form.getByLabel('Subscription channel').selectOption({ label: 'announcements' });
  await form.getByLabel('Subscription bot').selectOption({ label: 'MEE6 · 123459' });
  expect(calls).toEqual(['servers', 'details']);
  expect(connected).toBe(false);
  await expectContainedLayout(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: info.outputPath('discord-picker.png'),
    fullPage: true,
    mask: [form.getByLabel('Bot token')],
  });
  await form.getByRole('button', { name: 'Connect Discord' }).click();
  await expect(page.getByText('Discord connected', { exact: true })).toBeVisible();
  expect(connected).toBe(true);
  expect(
    await page.evaluate(
      (value) =>
        [sessionStorage, localStorage].some((store) => JSON.stringify(store).includes(value)),
      secret,
    ),
  ).toBe(false);
});
