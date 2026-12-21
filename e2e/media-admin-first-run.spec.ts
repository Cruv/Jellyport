import { countFirstRunActions } from '../scripts/baseline-bdc7d6b/first-run-actions';
import { test, expect, pairAndSignIn } from './first-run-fixtures';
import { expectContainedLayout } from './fixtures';

test('first run pairs Jellyfin, connects Emby, approves a library path and migrates a single account on the same checklist', async ({
  page,
  fresh,
}, info) => {
  const actions = await countFirstRunActions(page);
  const routes: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) routes.push(new URL(frame.url()).hash);
  });
  const patches: string[][] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === '/api/settings')
      patches.push(Object.keys(request.postDataJSON().changes).sort());
  });
  await pairAndSignIn(page);
  const login = (await actions()).length;
  await expect(page.getByRole('button', { name: 'Continue to migration' })).toBeDisabled();
  await expect(page.getByText('Discord · optional')).toBeVisible();
  await page.getByLabel('Emby server URL').fill('http://emby.example.invalid');
  await page.getByLabel('Emby API key').fill('synthetic-emby-key');
  await page.getByRole('button', { name: 'Connect Emby', exact: true }).click();
  await page.getByLabel('Jellyfin template user').selectOption({ label: 'Member template' });
  const paths = page.getByRole('checkbox', { name: '/media/movies → /library/movies' });
  await expect(paths).not.toBeChecked();
  await paths.check();
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('setup-checklist.png'), fullPage: true });
  await page.getByRole('button', { name: 'Continue to migration' }).click();
  await expect(page.getByRole('heading', { name: 'Migrate users', level: 1 })).toBeVisible();
  const throughSetup = (await actions()).length;
  expect(patches).toEqual([
    ['emby_api_key', 'emby_url'],
    ['path_mappings', 'template_user_id'],
  ]);
  expect(fresh.app.jellyport.store.settings().path_mappings).toEqual([
    { source: '/media/movies', target: '/library/movies' },
  ]);
  await page.getByRole('checkbox', { name: 'Select alex', exact: true }).check();
  await page.getByRole('button', { name: 'Preview migration (1)' }).click();
  await page
    .getByRole('dialog', { name: 'Review your migration' })
    .getByRole('button', { name: 'Start migration' })
    .click();
  const report = page.getByRole('dialog', { name: 'Migration details' });
  await expect(report.getByText('Completed', { exact: true })).toHaveCount(2, { timeout: 12000 });
  await expect(report).toContainText('3 verified');
  await expect(report).toContainText('75.0% matched');
  await expect(report).not.toContainText('Needs review');
  const jobs = fresh.app.jellyport.store.jobs();
  expect(jobs).toHaveLength(1);
  await expect(report).not.toContainText(jobs[0]!.id);
  await expect(report).not.toContainText(
    /Technical details|Operation timing|Discord delivery|View bot messages/,
  );
  await expect(page.getByRole('checkbox', { name: 'Use saved Emby snapshot' })).toHaveCount(0);
  expect(jobs[0]!.results[0]!.migration_outcome?.execution).toBe('verified');
  const alex = fresh.servers.users.jellyfin.find((user) => user.Name === 'alex');
  expect(alex?.Id).toBeTruthy();
  expect(fresh.servers.played[alex!.Id]).toEqual(new Set(['1', '2', '3']));
  const inputs = await actions();
  const result = { device: info.project.name, login, throughSetup, total: inputs.length, inputs };
  console.log(JSON.stringify(result));
  await info.attach('Administrator actions', {
    body: JSON.stringify(result),
    contentType: 'application/json',
  });
  // Pair and sign in, finish setup, select one source, preview and submit.
  expect({ login, throughSetup, total: inputs.length }).toEqual({
    login: 7,
    throughSetup: 13,
    total: 16,
  });
  expect(routes.some((route) => route.includes('settings'))).toBe(false);
});
