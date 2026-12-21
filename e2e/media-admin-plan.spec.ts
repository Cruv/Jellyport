import type { Page } from '@playwright/test';
import { test, expect, expectContainedLayout, navigate } from './media-admin-fixtures';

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

test('administrator actions · 100 exact accounts and two independent exceptions', async ({
  page,
  admin,
}, info) => {
  const { store } = admin.app.jellyport;
  const { users, played } = admin.servers;
  const policy = { IsDisabled: false, IsAdministrator: false };
  const exact = Array.from({ length: 100 }, (_, index) => {
    const name = 'member' + String(index + 1).padStart(3, '0');
    users.jellyfin.push({ Id: 'j-' + name, Name: name, Policy: { ...policy }, Configuration: {} });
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
  await page.goto('/#/overview');
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  // Observe rendered controls, including the mobile navigation drawer. No typed values are recorded.
  const inputs = await page.evaluateHandle(() => {
    const actions: string[] = [];
    document.addEventListener(
      'click',
      (event) => {
        if ((event.target as Element).closest('button, a, summary, input')) actions.push('click');
      },
      true,
    );
    document.addEventListener('input', () => actions.push('input'), true);
    return actions;
  });
  let previous = 0;
  const count = async (scenario: string, expected: number) => {
    const actions = (await inputs.jsonValue()).slice(previous);
    previous += actions.length;
    console.log(`${scenario}: ${actions.length} administrator actions`);
    await info.attach(scenario, {
      body: JSON.stringify({ scenario, total: actions.length, actions }),
      contentType: 'application/json',
    });
    expect(actions).toEqual(Array(expected).fill('click'));
  };
  await navigate(page, 'Migrate users');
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
  await count('100 exact Jellyfin usernames', info.project.name === 'desktop' ? 2 : 3);
  expect(submitted).toEqual(['bulk']);
  const jobs = store.jobs();
  expect(jobs.length).toBeGreaterThan(0);
  const ids = jobs.flatMap((job) => store.migrationSources(job.id)!.ids);
  expect(ids.sort()).toEqual(exact.map((user) => user.Id).sort());
  expect(new Set(ids).size).toBe(100);
  await page.getByRole('button', { name: 'Skip guestskip', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Skipped 1', exact: true })).toBeVisible();
  await count('Skip one unmatched account', 1);
  await page.getByRole('button', { name: 'Approve and migrate guestapprove', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Approved 101', exact: true })).toBeVisible();
  await count('Approve one unmatched account', 1);
  await expect.poll(() => store.activeJobCount(), { timeout: 15000 }).toBe(0);
  for (const user of exact) expect(played['j-' + user.Name]).toEqual(new Set(['1']));
  expect(users.jellyfin.some((user) => user.Name === 'guestskip')).toBe(false);
  const added = users.jellyfin.find((user) => user.Name === 'guestapprove');
  expect(played[added!.Id]).toEqual(new Set(['2']));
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
