import { test, expect, pairAndSignIn } from './first-run-fixtures';
import { expectContainedLayout } from './fixtures';

for (const paid of [true, false])
  test(
    paid
      ? 'first run preselects MEE6 tier and verification roles and reuses the member address in one save'
      : 'first run picks a Discord server, admin, role, channel and bot by name without saving an unverified token',
    async ({ page }, info) => {
      const errors: string[] = [];
      page.on('console', (entry) => {
        if (
          entry.type() === 'error' &&
          /style-src|refused to apply.*style|unsafe-inline|pattern attribute/i.test(entry.text())
        )
          errors.push('Native control error');
      });
      await pairAndSignIn(page, paid ? 'https://signin.example.invalid' : undefined);
      const guild = '888888888888888888';
      const app = '777777777777777777';
      const secret = crypto.randomUUID();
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
                  ...(paid
                    ? [
                        { id: '123460', name: 'Verified Crewmember' },
                        { id: '123461', name: 'Blackbeard ToS' },
                        { id: '123462', name: 'Sloop' },
                        { id: '123463', name: 'Brigantine' },
                        { id: '123464', name: 'Galleon' },
                      ]
                    : []),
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
            ...(paid
              ? {
                  onboarding_roles: {
                    guild_id: guild,
                    verified_role_id: '123460',
                    tos_role_id: '123461',
                    tiers: [
                      { tier_id: 'sloop', role_id: '123462' },
                      { tier_id: 'brigantine', role_id: '123463' },
                      { tier_id: 'galleon', role_id: '123464' },
                    ],
                  },
                  new_subscriber_source: 'mee6_roles',
                  auto_provision: true,
                  auto_create_new_subscribers: true,
                  auto_disable: true,
                }
              : {
                  discord_member_role_id: '123457',
                  discord_subscription_channel_id: '123458',
                  discord_subscription_bot_id: '123459',
                }),
          });
          expect(Object.keys(expected_revisions).sort()).toEqual(
            [...Object.keys(changes), 'discord_bot_token'].sort(),
          );
          expect(connected).toBe(false);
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
      if (paid) {
        await expect(form.getByLabel('Verified Crewmember')).toHaveValue('123460');
        await expect(form.getByLabel('Blackbeard ToS')).toHaveValue('123461');
        await expect(form.getByLabel(/Sloop · 1 account/)).toHaveValue('123462');
        await expect(form.getByLabel(/Brigantine · 2 accounts/)).toHaveValue('123463');
        await expect(form.getByLabel(/Galleon · 3 accounts/)).toHaveValue('123464');
        await expect(form.getByLabel('Member sign-in URL')).toHaveCount(0);
        await form
          .getByRole('checkbox', { name: 'Create Jellyfin accounts and DM login details' })
          .check();
        await form
          .getByRole('checkbox', { name: 'Automatically disable expired memberships' })
          .check();
      } else {
        await form.getByLabel('Active membership role').selectOption({ label: 'Subscriber' });
        await form.getByText('Trusted subscription announcements', { exact: false }).click();
        await form.getByLabel('Subscription channel').selectOption({ label: 'announcements' });
        await form.getByLabel('Subscription bot').selectOption({ label: 'MEE6 · 123459' });
      }
      expect(calls).toEqual(['servers', 'details']);
      expect(connected).toBe(false);
      await expectContainedLayout(page);
      await page.evaluate(() => window.scrollTo(0, 0));
      // Playwright injects its own styles during screenshots. Inspect the
      // product's console through role discovery and selection before capture.
      expect(errors).toEqual([]);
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
    },
  );
