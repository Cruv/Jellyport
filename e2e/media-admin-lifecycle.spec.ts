import { DiscordDeliveryError } from '../server/bot-messages';
import { test, expect, expectContainedLayout, paidOwner } from './media-admin-fixtures';

test('migration state follows the exact source through progress, reload and the household timeline', async ({
  page,
  admin,
}, info) => {
  const { service, store } = admin.app.jellyport;
  store.saveSettings({
    ...store.settings(),
    discord_enabled: true,
    discord_guild_id: '333333333333333333',
  });
  service.memberships.save(
    {
      discord_user_id: paidOwner,
      base_username: 'crew_owner',
      tier_id: 'brigantine',
      account_limit: 2,
      active: true,
      provision_jellyfin: true,
    },
    store.settings(),
  );
  service.profiles.save(
    { kind: 'emby', user_id: 'e-alex', family: true, notes: '', owner_name: '' },
    store.settings(),
    '',
  );
  await page.goto('/#/migrate');
  const row = (name: string) =>
    page
      .getByRole('row')
      .filter({ has: page.getByRole('checkbox', { name: `Select ${name}`, exact: true }) });
  const alex = row('alex');
  await expect(alex).toContainText('Never synced');
  await expect(row('river')).toContainText('Username match');
  await expect(row('river')).toContainText('Never synced');
  await page.getByRole('checkbox', { name: 'Use saved Emby snapshot', exact: true }).uncheck();
  await alex.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Preview migration (1)' }).click();
  const review = page.getByRole('dialog', { name: 'Review your migration' });
  await review.getByRole('searchbox', { name: 'Discord owner' }).fill('crew_owner');
  await review.getByRole('button', { name: 'Select @crew_owner' }).click();

  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const factory = service.clientFactory;
  service.clientFactory = (...args) => {
    const client = factory(...args);
    if (args[2] === 'emby') {
      const read = client.migrationState!.bind(client);
      client.migrationState = async (...params) => {
        await paused;
        return read(...params);
      };
    }
    return client;
  };
  try {
    await review.getByRole('button', { name: 'Start migration' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await expect(alex).toContainText('Migrating', { timeout: 8000 });
    await expect(alex.locator('time')).toHaveCount(0);
    await expect(row('sam')).toContainText('Never synced');
  } finally {
    resume();
  }
  await expect(alex).toContainText('Migrated', { timeout: 12000 });
  await expect(alex).toContainText('75.0% matched');
  await expect(alex).toContainText('Last synced');
  const sync = await alex.locator('time').getAttribute('datetime');
  expect(Date.parse(sync!)).toBeGreaterThan(0);
  await page.reload();
  await expect(alex).toContainText('Migrated');
  await expect(alex.locator('time')).toHaveAttribute('datetime', sync!);
  await expect(row('river')).toContainText('Never synced');
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('lifecycle-roster.png'), fullPage: true });

  await page.goto('/#/memberships/accounts/list');
  await page.getByRole('button', { name: 'Open household timeline for crew_owner' }).click();
  const timeline = page.getByRole('dialog', { name: 'Household timeline for crew_owner' });
  const slot = timeline.getByRole('region', { name: 'Slot 1' });
  await expect(slot).toContainText('Family');
  await expect(slot).toContainText('Emby · alex');
  await expect(slot).toContainText('Jellyfin · alex');
  await expect(slot).toContainText('Migrated');
  await expect(slot).toContainText('75.0% matched');
  await expect(slot.locator('time')).toHaveAttribute('datetime', sync!);
  await expect(timeline).toContainText('Confirmed Emby account alex');
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('lifecycle-timeline.png') });
});

test('a lost migration create response can be checked and finished directly from the account outcome', async ({
  page,
  admin,
  mutations,
}) => {
  const { servers, app } = admin;
  const { store } = app.jellyport;
  const name = 'guest04';
  const source = 'e-guest04';
  servers.users.emby.push({
    Name: name,
    Id: source,
    Policy: { IsAdministrator: false, IsDisabled: false },
  });
  servers.played[source] = new Set(['1']);
  servers.userData[source] = { '2': { IsFavorite: true } };
  admin.loseCreateResponse(name);
  await page.goto('/#/migrate');
  await page.getByRole('button', { name: 'Approve and migrate ' + name, exact: true }).click();
  const open = page.getByRole('button', { name: 'Open operation for ' + name, exact: true });
  await expect(open).toBeVisible({ timeout: 12000 });
  await expect.poll(() => store.account(name)?.status).toBe('uncertain');
  const account = servers.users.jellyfin.find((user) => user.Name === name)!;
  expect(account).toBeDefined();
  expect(admin.stateWrites).toEqual([]);
  const proof = servers.generatedCredentials.get(account.Id);
  expect(proof).toBeDefined();
  await open.click();
  const report = page.getByRole('dialog', { name: 'Migration details' });
  const outcome = report
    .locator('.job-result')
    .filter({ has: page.getByRole('heading', { name, exact: true }) });
  const resume = outcome.getByRole('button', { name: 'Check and continue', exact: true });
  await expect(resume).toBeVisible();
  await expect(report.getByRole('textbox')).toHaveCount(0);
  await expectContainedLayout(page);
  const accepted = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/continue'),
  );
  await resume.click();
  const response = await accepted;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON()).toEqual({ source_user_id: source });
  const followUp = await response.json();
  await expect.poll(() => store.job(followUp.id)?.status).toBe('completed');
  expect(store.job(followUp.id)?.results[0]).toMatchObject({
    source_user_id: source,
    target_user_id: account.Id,
    status: 'completed',
  });
  expect(store.account(name)).toMatchObject({ status: 'ready', remote_id: account.Id });
  expect(servers.users.jellyfin.filter((u) => u.Name === name).map((u) => u.Id)).toEqual([
    account.Id,
  ]);
  expect(servers.generatedCredentials.get(account.Id)).toBe(proof);
  expect(servers.played[account.Id]).toEqual(new Set(['1']));
  expect(servers.userData[account.Id]?.['2']?.IsFavorite).toBe(true);
  expect(admin.createdCredentials).toHaveLength(1);
  expect(mutations.filter((m) => m.endsWith('/continue'))).toEqual([
    'POST /api/jobs/' + followUp.follow_up_job_id + '/continue',
  ]);
  await expect(report.getByText('Completed', { exact: true }).first()).toBeVisible();
  await report.getByRole('button', { name: 'Close', exact: true }).click();
  const row = page.getByRole('row').filter({ has: open });
  await expect(row).toContainText('Migrated');
  await expect(row).not.toContainText('Blocked');
});

test('a refused private message stays first on a completed run and retries only its own delivery', async ({
  page,
  admin,
  mutations,
}) => {
  const { store, service } = admin.app.jellyport;
  const guild = '900000000000000001',
    paid = '900000000000000002',
    verified = '900000000000000003',
    tos = '900000000000000004';
  store.saveSettings({
    ...store.settings(),
    discord_enabled: true,
    discord_guild_id: guild,
    new_subscriber_source: 'mee6_roles',
    onboarding_roles: {
      guild_id: guild,
      verified_role_id: verified,
      tos_role_id: tos,
      tiers: [{ tier_id: 'sloop', role_id: paid }],
    },
  });
  const members = Array.from({ length: 6 }, (_, index) => ({
    id: String(700_000_000_000_000_000n + BigInt(index)),
    username: 'sailor' + index,
    roles: [paid, verified, tos],
  }));
  admin.servers.users.emby = [];
  for (const { username } of members) {
    const Id = 'e-' + username;
    admin.servers.users.emby.push({
      Name: username,
      Id,
      Policy: { IsAdministrator: false, IsDisabled: false },
    });
    admin.servers.played[Id] = new Set(['2']);
  }
  const bot = service.bot!;
  const lookup = async (id: string) => members.find((member) => member.id === id)!;
  bot.recipientIdentity = lookup;
  bot.onboardingMember = lookup;
  bot.listIdentityMembers = async () => ({
    members,
    complete: true,
    fetched_at: new Date().toISOString(),
  });
  const blocked = members.at(-1)!;
  const messages: string[] = [];
  bot.sendCredentials = async (id, username, generated, _url, _active, _message, delivery) => {
    delivery?.guard();
    const recipient = await lookup(id);
    if (
      recipient.username !== username ||
      !admin.createdCredentials.some((c) => c.username === username && c.password === generated)
    )
      throw new Error('Wrong recipient or credentials');
    messages.push(username);
    if (id === blocked.id && messages.filter((name) => name === username).length === 1)
      throw new DiscordDeliveryError('rejected');
  };
  await page.goto('/#/migrate');
  await page.getByRole('button', { name: 'Approve & migrate 6 matches' }).click();
  await expect.poll(() => messages.length, { timeout: 15000 }).toBe(6);
  await page.getByRole('button', { name: 'Open operation', exact: true }).click();
  const report = page.getByRole('dialog', { name: 'Migration details' });
  await expect(report).toContainText('5 done · 1 to resend');
  await expect(report).not.toContainText('Needs review');
  const first = report.locator('.job-result').first();
  await expect(first.getByRole('heading', { name: blocked.username, exact: true })).toBeVisible();
  await expect(report.locator('details.job-result')).toHaveCount(5);
  await expectContainedLayout(page);
  const before = [admin.writes.length, admin.stateWrites.length];
  await first.getByRole('button', { name: 'Resend private message' }).click();
  await expect(report).toContainText('6 done');
  await expect(report.getByRole('button', { name: 'Resend private message' })).toHaveCount(0);
  expect(messages.slice(6)).toEqual([blocked.username]);
  expect(mutations.filter((m) => m.endsWith('/resend'))).toHaveLength(1);
  expect([admin.writes.length, admin.stateWrites.length]).toEqual(before);
  expect(admin.createdCredentials).toHaveLength(6);
  await report.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search Emby users' }).fill(blocked.username);
  const row = page.getByRole('row').filter({ hasText: blocked.username });
  await expect(row).toContainText('Migrated');
  await expect(row).not.toContainText(/Never synced|Blocked/);
});
