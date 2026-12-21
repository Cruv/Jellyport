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
