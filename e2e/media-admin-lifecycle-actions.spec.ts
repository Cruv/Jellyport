import { completeMigrationWizard } from './fixtures';
import { test, expect, expectContainedLayout } from './media-admin-fixtures';

test('daily sync, final live cutover and restore stay on the reviewed account', async ({
  page,
  admin,
}, info) => {
  const { servers } = admin;
  const river = servers.users.emby.find((user) => user.Id === 'e-river')!;
  const originalPolicy = structuredClone(river.Policy);
  const selected = (name: string) =>
    page.getByRole('checkbox', { name: `Select ${name}`, exact: true });
  const row = page.getByRole('row').filter({ has: selected('river') });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: /Sync & cutover/ });
  const action = async (label: string, expected: string, bulk = false) => {
    await button(
      expected === 'undo'
        ? 'Undo for river'
        : bulk
          ? 'Sync & cutover (2)'
          : 'Sync & cutover for river',
    ).click();
    if (expected === 'cutover') {
      await expect(dialog).toContainText('final live sync');
      await expect(dialog).toContainText('disables Emby access');
      await expect(dialog).toContainText('private Discord message');
      await expectContainedLayout(page);
      await page.screenshot({ path: info.outputPath('cutover.png') });
    }
    const accepted = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/migrations/lifecycle',
    );
    await dialog.getByRole('button', { name: label, exact: true }).click();
    const response = await accepted;
    expect(response.request().postDataJSON()).toEqual({
      action: expected,
      users: [{ id: 'e-river', revision: expect.any(String) }],
    });
    expect(response.ok()).toBe(true);
    const { results } = await response.json();
    expect(results).toHaveLength(1);
    expect(results[0].error).toBeUndefined();
    await expect(dialog.getByRole('status', { name: 'Sync and cutover results' })).toContainText(
      'river',
    );
    if (results[0].job_id)
      await expect(dialog.getByRole('button', { name: 'Open report' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close dialog' }).click();
  };

  await page.goto('/#/migrate');
  await selected('river').check();
  await button('Preview migration (1)').click();
  const review = page.getByRole('dialog', { name: 'Review your migration' });
  await completeMigrationWizard(review);
  await review.getByRole('button', { name: 'Start migration' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(row).toContainText('Daily sync on', { timeout: 12000 });
  expect(servers.played['j-river']).toEqual(new Set(['1', '2']));
  await action('Pause daily sync', 'pause');
  await expect(row).toContainText('Daily sync paused');
  await action('Enable daily sync', 'enable');
  await expect(row).toContainText('Daily sync on');
  await page.reload();
  await expect(row).toContainText('Daily sync on');
  await selected('river').check();
  await selected('sam').check();
  await action('Pause daily sync (1)', 'pause', true);
  await expect(selected('river')).not.toBeChecked();
  await expect(selected('sam')).not.toBeChecked();
  await expect(button('Preview migration')).toBeDisabled();
  await expect(row).toContainText('Daily sync paused');

  // Emby advanced since the first sync. The cutover job must copy the new play.
  servers.played['e-river'].add('3');
  await action('Cut over to Jellyfin', 'cutover');
  await expect(row).toContainText('Cut over', { timeout: 12000 });
  expect(servers.played['j-river']).toEqual(new Set(['1', '2', '3']));
  expect(river.Policy).toEqual({ ...originalPolicy, IsDisabled: true });
  await expect(row).not.toContainText('Blocked');
  await expect(row).toContainText('Done');
  await expect(button('Undo for river')).toBeVisible();
  await action('Re-enable Emby', 'undo');
  await expect(row).toContainText('Migrated');
  await page.reload();
  await expect(row).toContainText('Migrated');
  await expect(button('Undo for river')).toHaveCount(0);
  expect(river.Policy).toEqual(originalPolicy);
  expect(admin.writes.filter(({ kind }) => kind === 'emby')).toEqual([
    { kind: 'emby', method: 'setPolicy', id: 'e-river' },
    { kind: 'emby', method: 'setPolicy', id: 'e-river' },
  ]);
  await expectContainedLayout(page);
});
