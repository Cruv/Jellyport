import { completeMigrationWizard } from './fixtures';
import { test, expect, navigate, expectContainedLayout } from './fixtures';

test('creates an independent account and reveals its credentials only on request', async ({
  page,
  mutations,
}, info) => {
  await page.goto('/');
  await navigate(page, 'Create account');
  const username = `browser-test-${info.project.name}`;
  let acceptedJob = '';
  let submissionReceipt = '';
  await page.route(
    '**/api/accounts',
    async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(202);
      const { id } = await response.json();
      acceptedJob = id;
      submissionReceipt = route.request().headers()['x-jellyport-submission']!;
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole('textbox', { name: 'Username', exact: true }).fill(username);
  await page.getByRole('main').getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(
    page.getByText('Could not reach Jellyport. Find the operation in Activity.', { exact: true }),
  ).toBeVisible();
  expect(submissionReceipt).toMatch(/^[a-f\d-]{36}$/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Create account', level: 1 })).toBeVisible();
  await expect(page.getByText('Operations tray', { exact: true })).toHaveCount(0);
  const pending = page.getByRole('heading', { name: 'Pending submissions', exact: true });
  await expect(pending).toHaveCount(0);
  await navigate(page, 'Activity');
  await expect(pending).toBeVisible();
  await expectContainedLayout(page);
  const lookup = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/api/jobs/receipts/${submissionReceipt}`,
  );
  await page.getByRole('button', { name: 'Find operation', exact: true }).click();
  expect(await (await lookup).json()).toEqual({ job_id: acceptedJob });
  const details = page.getByRole('dialog', { name: 'Operation details' });
  await expect(details).toBeVisible();
  await expect(details).toContainText(username);
  await details.getByRole('button', { name: 'Reveal new credentials', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Reveal new account credentials?' });
  await expect(confirmation).toContainText('one-time view');
  expect(mutations.filter((request) => request.endsWith('/credentials'))).toEqual([]);
  let forwarded!: () => void;
  let dropResponse!: () => void;
  const firstReceived = new Promise<void>((resolve) => {
    forwarded = resolve;
  });
  const drop = new Promise<void>((resolve) => {
    dropResponse = resolve;
  });
  await page.route(
    '**/api/jobs/*/credentials',
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      forwarded();
      await drop;
      await route.abort();
    },
    { times: 1 },
  );
  await confirmation.getByRole('button', { name: 'Reveal credentials', exact: true }).click();
  try {
    await firstReceived;
    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await expect(confirmation.getByRole('button', { name: 'Close dialog' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(confirmation).toBeVisible();
  } finally {
    dropResponse();
  }
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Activity', level: 1 })).toBeVisible();
  await expect(pending).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search operations' }).fill(username);
  const report = page.getByRole('row').filter({ hasText: username });
  await report.getByRole('button', { name: 'View operation details', exact: true }).click();
  await details.getByRole('button', { name: 'Reveal new credentials', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Reveal credentials', exact: true }).click();
  const credentials = page.getByRole('dialog', { name: 'New account credentials', exact: true });
  await expect(credentials).toBeVisible();
  await expect(credentials).toContainText(username);
  await expect(
    credentials.getByRole('button', { name: 'Copy credentials', exact: true }),
  ).toBeVisible();
  await expectContainedLayout(page);
  const consumed = page.waitForResponse(
    (response) =>
      response.request().method() === 'DELETE' &&
      new URL(response.url()).pathname.endsWith('/credentials/receipt'),
  );
  await credentials.getByRole('button', { name: 'Close dialog', exact: true }).click();
  expect((await consumed).ok()).toBe(true);
  await expect(credentials).toHaveCount(0);
  expect(mutations.filter((request) => request === 'POST /api/accounts')).toHaveLength(1);
  expect(mutations.filter((request) => request.endsWith('/credentials'))).toHaveLength(2);
  const storage = await page.evaluate(() => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
  }));
  expect(storage).toEqual({ local: {}, session: {} });
  await navigate(page, 'Users');
  await page.getByRole('searchbox', { name: 'Search users' }).fill(username);
  await expect(page.getByRole('table')).toContainText(username);
});

test('explicit approval runs a played-status and favorites migration through the real demo backend', async ({
  page,
  mutations,
}) => {
  await page.goto('/');
  await navigate(page, 'Migrate users');
  await page.getByRole('checkbox', { name: 'Use saved Emby snapshot' }).uncheck();
  await page.getByRole('checkbox', { name: 'Select river', exact: true }).check();
  await page.getByRole('button', { name: 'Preview migration (1)', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review your migration' });
  await completeMigrationWizard(review);
  await expect(review).toBeVisible();
  expect(mutations).not.toContain('POST /api/migrations');
  const accepted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/migrations' &&
      response.request().method() === 'POST',
  );
  await review.getByRole('button', { name: 'Start migration', exact: true }).click();
  const response = await accepted;
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  const details = page.getByRole('dialog', { name: 'Migration details' });
  await expect(details).toBeVisible();
  await expect(details).toContainText('Independent played-status and favorites verification', {
    timeout: 15_000,
  });
  await expect
    .poll(async () => (await (await page.request.get(`/api/jobs/${id}`)).json()).status)
    .toBe('completed');
  const job = await (await page.request.get(`/api/jobs/${id}`)).json();
  expect(job.migration_scope).toBe('played_favorites');
  expect(job.results).toHaveLength(1);
  const result = job.results[0];
  expect(result.username).toBe('river');
  expect(result.created).not.toBe(true);
  expect(result.data.verification.missing).toBe(0);
  expect(result.data.verification.mismatched).toBe(0);
  expect(result.data.resume_positions).toBe(0);
  expect(result.data.favorites).toBe(0);
  expect(result.data.playlists_created).toBe(0);
  expect(mutations.filter((request) => request === 'POST /api/migrations')).toHaveLength(1);
  await details.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(details).toHaveCount(0);
});

test('the full demo migration shows verified success and the skipped title separately', async ({
  page,
}) => {
  await page.goto('/');
  await navigate(page, 'Migrate users');
  await page.getByRole('checkbox', { name: 'Select all visible Emby users' }).check();
  await page.getByRole('button', { name: 'Preview migration (3)' }).click();
  const review = page.getByRole('dialog', { name: 'Review your migration' });
  await completeMigrationWizard(review);
  await review.getByRole('button', { name: 'Start migration', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Migration details' });
  await expect(details.getByText('75.0% matched', { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(details.getByText('Completed', { exact: true })).toHaveCount(4);
  await expect(details).toContainText('1 unmatched');
  await expect(details).not.toContainText('Needs review');
  await expect(details).not.toContainText('Check Jellyfin connection');
  await expect(details).not.toContainText('Review remaining accounts');
  await expectContainedLayout(page);
});

test('the isolated demo shows Discord members and billing with usable media accounts', async ({
  page,
}) => {
  await page.goto('/');
  await navigate(page, 'Migrate users');
  await page.getByRole('button', { name: 'Discord members', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Access exception for / })).toHaveCount(3);
  await page.getByRole('searchbox', { name: 'Search Discord members' }).fill('crew_owner');
  await expect(page.getByText('@crew_owner', { exact: true })).toBeVisible();
  await expectContainedLayout(page);
  await navigate(page, 'Settings');
  await page.getByRole('tab', { name: 'Stripe', exact: true }).click();
  await expect(page.getByText('Simulated subscriptions', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Review links' }).click();
  await expect(page.getByText('Synthetic new member', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: 'Identity links' }).selectOption('linked');
  const crew = page.getByRole('article').filter({ hasText: 'Synthetic crew owner' });
  await expect(crew).toContainText('@crew_owner');
  await expectContainedLayout(page);
  await navigate(page, 'Users');
  await page.getByRole('searchbox', { name: 'Search users' }).fill('alex');
  const alex = page.getByRole('row').filter({ hasText: /alex/ });
  await expect(alex).toHaveCount(1);
  await expect(alex).not.toContainText('Protected administrator');
});
