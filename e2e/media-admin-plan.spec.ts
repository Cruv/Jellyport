import { test as fromEmpty, type Page } from '@playwright/test';
import { test, expect, expectContainedLayout } from './media-admin-fixtures';
import { startCommunity } from '../tests-ts/fixtures/community';
import { walkFromEmpty } from './community-walk';

async function openExactReport(page: Page, username: string, id: string) {
  const opened = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/jobs/' + id,
  );
  await page.getByRole('button', { name: 'Open operation for ' + username, exact: true }).click();
  const response = await opened;
  expect(response.ok()).toBe(true);
  expect((await response.json()).id).toBe(id);
  const report = page.getByRole('dialog', { name: 'Migration details' });
  await expect(report.getByRole('heading', { name: username, exact: true })).toBeVisible();
  await expect(report).not.toContainText(id);
}

fromEmpty.use({ trace: 'off', screenshot: 'off' });
fromEmpty.describe('from empty', () => {
  fromEmpty('100 exact accounts and two independent exceptions', async ({ page }, info) => {
    const fixture = await startCommunity();
    try {
      const { store } = fixture.app.jellyport;
      const { users, played } = fixture.media;
      const policy = { IsDisabled: false, IsAdministrator: false };
      const exact = Array.from({ length: 100 }, (_, index) => {
        const name = 'member' + String(index + 1).padStart(3, '0');
        users.jellyfin.push({
          Id: 'j-' + name,
          Name: name,
          Policy: { ...policy },
          Configuration: {},
        });
        played['e-' + name] = new Set(['1']);
        return { Id: 'e-' + name, Name: name, Policy: { ...policy } };
      });
      users.emby = [
        { Id: 'e-approve', Name: 'guestapprove', Policy: { ...policy } },
        { Id: 'e-skip', Name: 'guestskip', Policy: { ...policy } },
        ...exact,
      ];
      played['e-approve'] = new Set(['2']);
      const path = '/api/migrations/plan';
      const submitted: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === path)
          submitted.push(request.postDataJSON().action);
      });
      const record = await walkFromEmpty(page, fixture, info);
      const bulk = page.getByRole('button', { name: 'Approve & migrate 100 matches', exact: true });
      await expect(bulk).toBeEnabled();
      await expect(page.getByRole('button', { name: 'Exceptions 2', exact: true })).toBeVisible();
      expect(submitted).toEqual([]);
      expect(store.jobCount()).toBe(0);
      await expectContainedLayout(page);
      await page.screenshot({ path: info.outputPath('plan-before.png'), fullPage: true });
      await bulk.click();
      await expect(page.getByRole('button', { name: 'Approved 100', exact: true })).toBeVisible({
        timeout: 15000,
      });
      expect(await record('100 exact Jellyfin usernames')).toBe(1);
      expect(submitted).toEqual(['bulk']);
      const jobs = store.jobs();
      expect(jobs.length).toBeGreaterThan(0);
      const ids = jobs.flatMap((job) => store.migrationSources(job.id)!.ids);
      expect(ids.sort()).toEqual(exact.map((user) => user.Id).sort());
      expect(new Set(ids).size).toBe(100);
      expect(fixture.creates).toEqual([]);
      await page.getByRole('button', { name: 'Skip guestskip', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Skipped 1', exact: true })).toBeVisible();
      expect(await record('Skip one unmatched account')).toBe(1);
      await page
        .getByRole('button', { name: 'Approve and migrate guestapprove', exact: true })
        .click();
      await expect(page.getByRole('button', { name: 'Approved 101', exact: true })).toBeVisible();
      expect(await record('Approve one unmatched account')).toBe(1);
      await expect.poll(() => store.activeJobCount(), { timeout: 15000 }).toBe(0);
      for (const user of exact) expect(played['j-' + user.Name]).toEqual(new Set(['1']));
      expect(users.jellyfin.some((user) => user.Name === 'guestskip')).toBe(false);
      const added = users.jellyfin.find((user) => user.Name === 'guestapprove');
      expect(played[added!.Id]).toEqual(new Set(['2']));
      expect(fixture.creates).toEqual(['guestapprove']);
      expect(fixture.gateway.messages).toHaveLength(0);
      await page.reload();
      await expect(page.getByRole('button', { name: 'Skipped 1', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Approved 101', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Restore guestskip to plan' })).toBeVisible();
      await expect(bulk).toHaveCount(0);
      await expectContainedLayout(page);
      await page.screenshot({ path: info.outputPath('plan-resumed.png'), fullPage: true });
      const single = store
        .jobs()
        .find((job) => store.migrationSources(job.id)?.ids.includes('e-approve'));
      expect(single).toBeDefined();
      await openExactReport(page, 'guestapprove', single!.id);
      expect(submitted).toEqual(['bulk', 'skip', 'accept']);
      expect(
        store
          .jobs()
          .flatMap((job) => store.migrationSources(job.id)!.ids)
          .sort(),
      ).toEqual([...ids, 'e-approve'].sort());
    } finally {
      await fixture.close();
    }
  });

  fromEmpty('cut over a migrated account and undo without refreshing', async ({ page }, info) => {
    const f = await startCommunity();
    try {
      const source = f.media.users.emby.find((u) => u.Id === 'e-river')!;
      f.media.users.emby = [source];
      const { sloop, verified, tos } = f.gateway.ids;
      const owner = f.gateway.join('river', [sloop, verified, tos], { silent: true });
      const record = await walkFromEmpty(page, f, info);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await button('Approve & migrate 1 match').click();
      await expect(button('Sync & cutover for river')).toBeVisible({ timeout: 15000 });
      expect(await record('Migrate river')).toBe(1);
      f.media.played[source.Id]!.add('3');
      await button('Sync & cutover for river').click();
      await button('Cut over to Jellyfin').click();
      await expect(button('Re-enable Emby')).toBeVisible({ timeout: 15000 });
      expect(await record('Final sync and disable Emby')).toBe(2);
      expect(source.Policy?.IsDisabled).toBe(true);
      expect(f.media.played['j-river']).toEqual(new Set(['1', '2', '3']));
      expect(f.gateway.messages.map((message) => message.recipient)).toEqual([owner]);
      await button('Close dialog').click();
      await expect(button('Undo for river')).toBeVisible();
      expect(await record('Return to the updated plan')).toBe(1);
      await button('Undo for river').click();
      await button('Re-enable Emby').click();
      await expect.poll(() => source.Policy?.IsDisabled).toBe(false);
      expect(await record('Undo cutover from the row')).toBe(2);
      expect(f.creates).toEqual([]);
      expect(f.gateway.messages).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
  fromEmpty('check a lost create response and finish the migration', async ({ page }, info) => {
    const f = await startCommunity();
    try {
      const { media, app } = f;
      const { store } = app.jellyport;
      const Name = 'guest04',
        Id = 'e-guest04';
      media.users.emby = [{ Name, Id, Policy: { IsAdministrator: false, IsDisabled: false } }];
      media.played[Id] = new Set(['1', '3']);
      media.userData[Id] = { '2': { IsFavorite: true } };
      f.loseNextCreateFor(Name);
      const record = await walkFromEmpty(page, f, info);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await button('Approve and migrate guest04').click();
      await expect.poll(() => store.account(Name)?.status).toBe('uncertain');
      expect(await record('Approve migration with lost create response')).toBe(1);
      const target = media.users.jellyfin.find((row) => row.Name === Name)!;
      const proof = media.generatedCredentials.get(target.Id);
      expect(proof).toBeDefined();
      expect(media.played[target.Id]?.size ?? 0).toBe(0);
      const original = store.jobs()[0]!;
      await openExactReport(page, Name, original.id);
      const accepted = page.waitForResponse(
        (r) =>
          r.request().method() === 'POST' &&
          new URL(r.url()).pathname === '/api/jobs/' + original.id + '/continue',
      );
      await button('Check and continue').click();
      const response = await accepted;
      expect(response.status()).toBe(202);
      const next = (await response.json()).id;
      await expect.poll(() => store.job(next)?.status, { timeout: 15000 }).toBe('completed');
      expect(await record('Check and continue from the row')).toBe(2);
      expect(f.creates).toEqual([Name]);
      expect(store.jobCount()).toBe(2);
      const resumed = store.job(next)!;
      expect(resumed.follow_up_job_id).toBe(original.id);
      expect(resumed.results[0]).toMatchObject({ source_user_id: Id, target_user_id: target.Id });
      expect(media.generatedCredentials.get(target.Id)).toBe(proof);
      expect(media.played[target.Id]).toEqual(new Set(['1', '3']));
      expect(media.userData[target.Id]?.['2']?.IsFavorite).toBe(true);
      await expect(
        page.getByRole('dialog').getByText('Completed', { exact: true }).first(),
      ).toBeVisible();
    } finally {
      await f.close();
    }
  });
});

test('a lost acceptance reopens its exact operation after reload without starting it again', async ({
  page,
  admin,
}) => {
  const { store } = admin.app.jellyport;
  await page.goto('/#/migrate');
  let posts = 0;
  let accepted: string | undefined;
  await page.route('**/api/migrations/plan', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts++;
    const response = await route.fetch();
    expect(response.status()).toBe(202);
    accepted = (await response.json()).jobs[0];
    await route.abort('failed');
  });
  await page.getByRole('button', { name: 'Approve and migrate alex', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Could not reach Jellyport');
  expect(accepted).toBeTruthy();
  await expect(
    page.getByRole('button', { name: 'Approve and migrate alex', exact: true }),
  ).toHaveCount(0);
  await page.reload();
  await openExactReport(page, 'alex', accepted!);
  expect(store.jobCount()).toBe(1);
  expect(posts).toBe(1);
});

test('exceptions stay readable on phones with ten compact accounts on the first page', async ({
  page,
  admin,
}, info) => {
  const errors: string[] = [];
  page.on('console', (entry) => {
    if (
      entry.type() === 'error' &&
      /style-src|refused to apply.*style|unsafe-inline/i.test(entry.text())
    )
      errors.push('Blocked style');
  });
  admin.servers.users.emby = Array.from({ length: 14 }, (_, index) => ({
    Id: 'exception-' + index,
    Name: 'guest' + String(index).padStart(2, '0'),
    Policy: { IsDisabled: false, IsAdministrator: false },
  }));
  await page.goto('/#/migrate');
  await page.getByRole('button', { name: 'Exceptions 14', exact: true }).click();
  const rows = page.locator('.migration-table tbody tr');
  const compact = info.project.name !== 'desktop';
  await expect(rows).toHaveCount(compact ? 10 : 14);
  if (compact) {
    const heights = await rows.evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().height),
    );
    expect(Math.max(...heights)).toBeLessThan(295);
    await page
      .getByRole('navigation', { name: 'Emby users' })
      .getByRole('button', { name: 'Next page' })
      .click();
    await expect(rows).toHaveCount(4);
    await expect(rows.last()).toContainText('guest13');
  }
  await expectContainedLayout(page);
  expect(errors).toEqual([]);
  expect(admin.writes).toEqual([]);
});
