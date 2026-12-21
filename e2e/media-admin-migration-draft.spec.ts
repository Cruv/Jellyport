import type { Page } from '@playwright/test';
import { test, expect, expectContainedLayout } from './media-admin-fixtures';

async function chooseDestination(page: Page) {
  await page.goto('/#/migrate');
  await page.getByRole('checkbox', { name: 'Use saved Emby snapshot' }).uncheck();
  await page.getByRole('checkbox', { name: 'Select sam', exact: true }).check();
  await page.getByRole('button', { name: 'Preview migration (1)' }).click();
  const review = page.getByRole('dialog', { name: 'Review your migration' });
  const destination = review.getByRole('combobox', { name: 'Jellyfin destination for sam' });
  const start = review.getByRole('button', { name: 'Start migration' });
  await destination.selectOption({ label: 'other_member' });
  await expect(destination).toHaveValue('j-other');
  await expect(start).toBeEnabled();
  await expect(review).toContainText('Merge into existing account');
  return { review, destination, start };
}

test('reload and resume recheck the chosen Jellyfin account and queue exactly one migration', async ({
  page,
  admin,
  mutations,
}) => {
  const { review, destination, start } = await chooseDestination(page);
  const draft = async () => (await (await admin.client.get('/api/migrations/draft')).json()).draft;
  expect(await draft()).toMatchObject({
    use_snapshots: false,
    choices: { 'e-sam': { target_id: 'j-other', target_username: 'other_member' } },
    users: [{ source_user_id: 'e-sam', target_user_id: null }],
  });
  const savedLocally = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(savedLocally).not.toMatch(/j-other|other_member|e-sam/);
  await page.reload();
  await page.getByRole('button', { name: 'Resume migration' }).click();
  await expect(destination).toHaveValue('j-other');
  await expect(start).toBeEnabled();
  await expectContainedLayout(page);
  const reviews = mutations.filter((operation) => operation.endsWith('/account'));
  expect(reviews).toHaveLength(2);
  expect(reviews[1]).not.toBe(reviews[0]);
  expect(admin.app.jellyport.store.jobs()).toHaveLength(0);
  const accepted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/migrations' &&
      response.request().method() === 'POST',
  );
  await start.click();
  const response = await accepted;
  expect(response.status()).toBe(202);
  const job = await response.json();
  await expect(review).toHaveCount(0);
  await expect.poll(() => admin.app.jellyport.store.job(job.id)?.status).toBe('completed');
  expect(admin.stateWrites).toEqual([{ user: 'j-other', item: '3', value: { Played: true } }]);
  expect(admin.createdCredentials).toHaveLength(0);
  expect(await draft()).toBeNull();
  const loaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/migrations/draft' &&
      response.request().method() === 'GET',
  );
  await page.goto('/?after-migration#/migrate');
  expect(await (await loaded).json()).toEqual({ draft: null });
  await expect(page.getByRole('checkbox', { name: 'Select sam', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume migration' })).toHaveCount(0);
  expect(mutations.filter((operation) => operation === 'POST /api/migrations')).toHaveLength(1);
  expect(admin.app.jellyport.store.jobs().map((entry) => entry.id)).toEqual([job.id]);
});

test('resuming after a same-name replacement keeps the original choice and blocks submission', async ({
  page,
  admin,
}) => {
  const { review, start } = await chooseDestination(page);
  const original = admin.servers.users.jellyfin.find((user) => user.Id === 'j-other')!;
  admin.servers.users.jellyfin.push({ ...original, Id: 'new-other-id' });
  original.Name = 'renamed_member';
  await page.reload();
  await page.getByRole('button', { name: 'Resume migration' }).click();
  await expect(review.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect(start).toBeDisabled();
  const { draft } = await (await admin.client.get('/api/migrations/draft')).json();
  expect(draft.choices['e-sam'].target_id).toBe('j-other');
  expect(admin.app.jellyport.store.jobs()).toHaveLength(0);
  expect(admin.stateWrites).toHaveLength(0);
});

test('a different preview opens after cancelling a saved draft and keeps the second account independent', async ({
  page,
  admin,
}) => {
  const { review } = await chooseDestination(page);
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await page.getByRole('checkbox', { name: 'Select river', exact: true }).check();
  await page.getByRole('button', { name: 'Preview migration (1)' }).click();
  await expect(review).toBeVisible();
  await expect(review.locator('.preview-user-header strong')).toHaveText('river');
  await expect(review.getByRole('button', { name: 'Start migration' })).toBeEnabled();
  await expect(
    review
      .getByRole('combobox', { name: 'Jellyfin destination for river' })
      .locator('option:checked'),
  ).toHaveText('river');
  const draft = async () => (await (await admin.client.get('/api/migrations/draft')).json()).draft;
  await expect
    .poll(draft)
    .toMatchObject({ users: [{ source_user_id: 'e-river', target_user_id: 'j-river' }] });
  expect((await draft()).choices).not.toHaveProperty('e-sam');
  await expectContainedLayout(page);
  expect(admin.app.jellyport.store.jobs()).toEqual([]);
  expect(admin.writes).toEqual([]);
  expect(admin.stateWrites).toEqual([]);
});
