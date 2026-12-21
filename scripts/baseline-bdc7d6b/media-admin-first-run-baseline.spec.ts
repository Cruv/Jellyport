import { test, expect } from '../e2e/first-run-fixtures';
import { completeMigrationWizard, navigate } from '../e2e/fixtures';
import { countFirstRunActions } from './first-run-actions';

test('bdc7d6b · new installation through first verified migration', async ({
  page,
  fresh,
}, info) => {
  const actions = await countFirstRunActions(page);
  await page.goto('/');
  await page.getByLabel('Jellyfin server URL').fill('http://jellyfin.example.invalid');
  await page.getByLabel('Jellyfin API key').fill('synthetic-jellyfin-key');
  await page.getByRole('button', { name: 'Connect Jellyfin' }).click();
  await page.getByLabel('Template user').selectOption({ label: 'Member template' });
  await page.getByRole('button', { name: 'Finish setup' }).click();
  await page.getByLabel('Jellyfin username').fill('admin');
  await page.getByLabel('Jellyfin password').fill('synthetic-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  const login = (await actions()).length;
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await page
    .getByLabel('Server URL', { exact: true })
    .filter({ visible: true })
    .fill('http://emby.example.invalid');
  await page
    .getByLabel('API key', { exact: true })
    .filter({ visible: true })
    .fill('synthetic-emby-key');
  await page.getByRole('tab', { name: 'Path mapping' }).click();
  await page.getByRole('button', { name: 'Add mapping' }).click();
  await page.getByLabel('Emby path prefix').fill('/media/movies');
  await page.getByLabel('Jellyfin path prefix').fill('/library/movies');
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/settings' && response.request().method() === 'PUT',
  );
  await page.getByRole('button', { name: 'Save settings' }).click();
  expect((await saved).ok()).toBe(true);
  expect(fresh.app.jellyport.store.settings().path_mappings).toEqual([
    { source: '/media/movies', target: '/library/movies' },
  ]);
  const throughSettings = (await actions()).length;
  await navigate(page, 'Migrate users');
  const check = page.getByRole('button', { name: 'Check requirements again' });
  const rechecked = await check.isVisible();
  if (rechecked) await check.click();
  await page.getByRole('checkbox', { name: 'Select alex', exact: true }).check();
  await page.getByRole('button', { name: 'Preview migration (1)' }).click();
  const review = page.getByRole('dialog', { name: 'Review your migration' });
  await completeMigrationWizard(review);
  await review.getByRole('button', { name: 'Start migration' }).click();
  const report = page.getByRole('dialog', { name: 'Migration details' });
  await expect(report).toContainText('3 verified');
  await expect(report).toContainText('75.0% matched');
  const alex = fresh.servers.users.jellyfin.find((user) => user.Name === 'alex');
  expect(alex?.Id).toBeTruthy();
  expect(fresh.servers.played[alex!.Id]).toEqual(new Set(['1', '2', '3']));
  const inputs = await actions();
  const result = {
    device: info.project.name,
    login,
    throughSettings,
    rechecked,
    total: inputs.length,
    inputs,
  };
  console.log(JSON.stringify(result));
  await info.attach('Administrator actions', {
    body: JSON.stringify(result),
    contentType: 'application/json',
  });
});
