import { discordAuthority } from '../server/discord-authority';
import { completeMigrationWizard } from './fixtures';
import type { Page, Response } from '@playwright/test';
import {
  test,
  expect,
  navigate,
  expectContainedLayout,
  paidOwner,
  guestOwner,
} from './media-admin-fixtures';
import type { AdminFixture } from './media-admin-fixtures';

test.afterEach(async ({ page }, info) => {
  if (info.status !== 'passed') return;
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('workflow-outcome.png'), fullPage: true });
});

async function finishJob(admin: AdminFixture, response: Response) {
  expect(response.ok()).toBe(true);
  const value = await response.json();
  const id = value.job?.id || value.id;
  expect(id, 'The accepted account operation has a durable job.').toBeTruthy();
  await expect
    .poll(async () => (await (await admin.client.get(`/api/jobs/${id}`)).json()).status, {
      timeout: 15_000,
    })
    .toMatch(/^(completed|partial|failed)$/);
  return await (await admin.client.get(`/api/jobs/${id}`)).json();
}

async function chooseMember(page: Page, username: string) {
  await page.getByRole('searchbox', { name: 'Discord member', exact: true }).fill(username);
  await page.getByRole('button', { name: `Select @${username}`, exact: true }).click();
}

async function queueMembership(page: Page, admin: AdminFixture, tier: string) {
  await page.getByRole('combobox', { name: 'Membership tier', exact: true }).selectOption(tier);
  const reviewAction = page.getByRole('button', { name: 'Review membership update', exact: true });
  await expect(reviewAction).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('membership-preflight-viewport.png') });
  await reviewAction.click();
  const review = page.getByRole('dialog', { name: 'Review membership update', exact: true });
  await expect(review).toBeVisible();
  const notice = review.locator('.toast');
  if (await notice.count()) await expect(notice).toHaveCSS('opacity', '1');
  await page.screenshot({ path: test.info().outputPath('membership-review-viewport.png') });
  const accepted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/memberships/workflow/accept' &&
      response.request().method() === 'POST',
  );
  await review.getByRole('button', { name: 'Queue membership update', exact: true }).click();
  const job = await finishJob(admin, await accepted);
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  return job;
}

test('saved connection repair reaches verified readiness without sending an unsaved draft', async ({
  page,
  admin,
  mutations,
}) => {
  admin.app.jellyport.store.saveSettings({
    ...admin.app.jellyport.store.settings(),
    emby_url: 'http://offline.example.invalid',
  });
  await page.goto('/#/overview');
  const connection = page.locator('.server-row').filter({ hasText: 'Emby' });
  await expect(connection).toContainText('Offline');
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Emby', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page
    .getByLabel('Server URL', { exact: true })
    .filter({ visible: true })
    .fill('http://emby.example.invalid');
  await page.getByRole('button', { name: 'Test saved connections', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Saved connection test', exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('.connection-test-results .server-row').filter({ hasText: 'Emby' }),
  ).toContainText('Offline');
  expect(admin.app.jellyport.store.settings().emby_url).toBe('http://offline.example.invalid');
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect
    .poll(() => admin.app.jellyport.store.settings().emby_url)
    .toBe('http://emby.example.invalid');
  await page.getByRole('button', { name: 'Test saved connections', exact: true }).click();
  await expect(
    page.locator('.connection-test-results .server-row').filter({ hasText: 'Emby' }),
  ).toContainText('Connected');
  await page.screenshot({ path: test.info().outputPath('saved-connections.png'), fullPage: true });
  await navigate(page, 'Overview');
  await expect(page.getByText('Servers are ready', { exact: true })).toBeVisible();
  expect(mutations.filter((request) => request === 'PUT /api/settings')).toHaveLength(1);
  expect(admin.writes).toEqual([]);
});

test('saving an exact destination mapping is reflected in migration review without changing an account', async ({
  page,
  admin,
  mutations,
}) => {
  const before = structuredClone(admin.servers.users.jellyfin);
  await page.goto('/#/mappings');
  await expect.poll(() => new URL(page.url()).hash).toBe('#/migrate');
  const edit = page.getByRole('button', { name: 'Edit migration for alex', exact: true });
  await edit.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Edit alex', exact: true });
  const custom = dialog.getByRole('textbox', { name: 'New Jellyfin username', exact: true });
  await custom.fill('synthetic_private_draft');
  expect(new URL(page.url()).hash).toBe('#/migrate');
  await page.reload();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await edit.click();
  await expect(custom).toHaveValue('alex');
  await dialog
    .getByRole('combobox', { name: 'Jellyfin destination', exact: true })
    .selectOption('j-river');
  await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const saved = await admin.client.get('/api/user-mappings');
  await expect
    .poll(async () => (await (await admin.client.get('/api/user-mappings')).json()).mappings.length)
    .toBe(1);
  expect(saved.ok()).toBe(true);
  expect((await (await admin.client.get('/api/user-mappings')).json()).mappings[0]).toMatchObject({
    source_user_id: 'e-alex',
    target_user_id: 'j-river',
    target_username: 'river',
  });
  await page.reload();
  await page.getByRole('checkbox', { name: 'Select alex', exact: true }).check();
  await page.getByRole('button', { name: 'Preview migration (1)', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Review your migration', exact: true });
  await completeMigrationWizard(review);
  await expect(review).toContainText('Mapped Emby account: alex → Jellyfin: river');
  await expect(review).toContainText('Merge into existing account');
  await expect(review).toContainText('History details deferred');
  await page.screenshot({ path: test.info().outputPath('mapped-review.png'), fullPage: true });
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(admin.servers.users.jellyfin).toEqual(before);
  expect(admin.writes).toEqual([]);
  expect(mutations).not.toContain('POST /api/migrations');
});

test('role copy and assignment precede applying only reviewed permissions to one exact account', async ({
  page,
  admin,
  mutations,
}) => {
  const originalTarget = structuredClone(
    admin.servers.users.jellyfin.find((user) => user.Id === 'j-river'),
  )!;
  const untouched = structuredClone(
    admin.servers.users.jellyfin.find((user) => user.Id === 'j-other'),
  )!;
  await page.goto('/#/roles');
  await page.getByRole('button', { name: 'Create role', exact: true }).click();
  await page.getByRole('textbox', { name: 'Role name', exact: true }).fill('Browser members');
  await page
    .getByRole('combobox', { name: 'Copy settings from', exact: true })
    .selectOption('template');
  await page.getByRole('button', { name: 'Copy settings', exact: true }).click();
  await page.getByRole('button', { name: 'Save new role', exact: true }).click();
  await expect
    .poll(async () => (await (await admin.client.get('/api/account-roles')).json()).roles.length)
    .toBe(1);
  expect(admin.writes).toEqual([]);
  await page.getByRole('tab', { name: 'Apply role', exact: true }).click();
  await page.getByRole('checkbox', { name: /^river / }).check();
  await page.getByRole('button', { name: 'Assign role', exact: true }).click();
  await expect
    .poll(
      async () => (await (await admin.client.get('/api/account-roles')).json()).assignments.length,
    )
    .toBe(1);
  expect(admin.writes).toEqual([]);
  await page.getByRole('checkbox', { name: /^Permissions Library access/ }).check();
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  let review = page.getByRole('dialog', { name: 'Apply role settings?', exact: true });
  await expect(review).toContainText('river');
  await expect(review).not.toContainText('other_member');
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(admin.writes).toEqual([]);
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  review = page.getByRole('dialog', { name: 'Apply role settings?', exact: true });
  const accepted = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/account-roles/apply',
  );
  await review.getByRole('button', { name: 'Apply settings', exact: true }).click();
  const job = await finishJob(admin, await accepted);
  expect(job.status).toBe('completed');
  const updated = admin.servers.users.jellyfin.find((user) => user.Id === 'j-river')!;
  expect(updated.Policy?.EnableMediaPlayback).toBe(true);
  expect(updated.Policy?.EnableContentDownloading).toBe(false);
  expect(updated.Configuration).toEqual(originalTarget.Configuration);
  expect(admin.servers.users.jellyfin.find((user) => user.Id === 'j-other')).toEqual(untouched);
  expect(admin.writes.map(({ method, id }) => ({ method, id }))).toEqual([
    { method: 'setPolicy', id: 'j-river' },
  ]);
  expect(mutations.filter((request) => request === 'POST /api/account-roles/apply')).toHaveLength(
    1,
  );
  await expect(
    page.getByRole('dialog').getByText('Completed', { exact: true }).first(),
  ).toBeVisible();
  await expectContainedLayout(page);
});

test('an uncertain account creation is inspected and recovered without creating a duplicate account', async ({
  page,
  admin,
  mutations,
}) => {
  const name = 'uncertain_member';
  admin.loseCreateResponse(name);
  await page.goto('/#/accounts');
  await page.getByRole('textbox', { name: 'Username', exact: true }).fill(name);
  const accepted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/accounts' &&
      response.request().method() === 'POST',
  );
  await page.getByRole('main').getByRole('button', { name: 'Create account', exact: true }).click();
  const failed = await finishJob(admin, await accepted);
  expect(failed.status).toBe('failed');
  expect(admin.app.jellyport.store.account(name)?.status).toBe('uncertain');
  const target = admin.servers.users.jellyfin.find((user) => user.Name === name)!;
  await page.getByRole('dialog').getByRole('button', { name: 'Close dialog', exact: true }).click();
  await navigate(page, 'Activity');
  await page.getByRole('searchbox', { name: 'Search operations', exact: true }).fill(failed.id);
  await page.getByRole('button', { name: 'View operation details', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('outcome is uncertain');
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Inspect interrupted creation', exact: true })
    .click();
  await expect.poll(() => new URL(page.url()).hash).toBe('#/accounts/recover');
  await expect(
    page.getByRole('tab', { name: 'Recover interrupted creation', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('textbox', { name: 'Account to inspect', exact: true }).fill('river');
  await page.getByRole('button', { name: 'Inspect account', exact: true }).click();
  await expect(page.getByText('river · Recovery unavailable', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Account to inspect', exact: true }).fill(name);
  await page.getByRole('button', { name: 'Inspect account', exact: true }).click();
  await expect(page.getByText(`${name} · Eligible for recovery`, { exact: true })).toBeVisible();
  const recover = page.getByRole('button', { name: 'Recover account', exact: true });
  await expect(recover).toBeDisabled();
  await page.getByRole('checkbox', { name: /I inspected this Jellyfin account/ }).check();
  const recovery = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/accounts/recover',
  );
  await recover.click();
  expect((await finishJob(admin, await recovery)).status).toBe('completed');
  expect(
    admin.servers.users.jellyfin.filter((user) => user.Name === name).map((user) => user.Id),
  ).toEqual([target.Id]);
  expect(admin.app.jellyport.store.account(name)?.remote_id).toBe(target.Id);
  expect(admin.app.jellyport.store.account(name)?.status).toBe('ready');
  expect(
    admin.writes.filter((write) => write.method === 'create' && write.id === name),
  ).toHaveLength(1);
  expect(mutations.filter((request) => request === 'POST /api/accounts/recover')).toHaveLength(1);
  await expect(
    page.getByRole('dialog').getByText('Completed', { exact: true }).first(),
  ).toBeVisible();
});

test('complimentary policy saves without media writes and paid slots downgrade and reactivate the same accounts', async ({
  page,
  admin,
}) => {
  test.setTimeout(60_000);
  await page.goto('/#/memberships/accounts/list');
  await page.getByRole('button', { name: 'Add member', exact: true }).click();
  await page
    .getByRole('combobox', { name: 'Membership type', exact: true })
    .selectOption('complimentary');
  await chooseMember(page, 'family_guest');
  await page.getByRole('button', { name: 'Save membership only', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await (await admin.client.get('/api/memberships')).json()).memberships.find(
          (item: { discord_user_id: string }) => item.discord_user_id === guestOwner,
        )?.access_mode,
    )
    .toBe('complimentary');
  expect(admin.writes).toEqual([]);
  await expect(page.locator('.toast-region')).toHaveCount(1);
  await expect(page.locator('.toast-region')).toContainText(
    'Membership saved. Accounts unchanged.',
  );
  await page.getByRole('tab', { name: /^Managed memberships(?: \d+)?$/ }).click();
  await page.getByRole('button', { name: 'Add member', exact: true }).click();
  await chooseMember(page, 'crew_owner');
  await page.getByRole('checkbox', { name: 'Create missing Jellyfin accounts' }).check();
  expect((await queueMembership(page, admin, 'galleon')).status).toBe('completed');
  const slots = [1, 2, 3].map((slot) => admin.app.jellyport.store.link(paidOwner, slot)!);
  expect(slots.map((slot) => slot.username)).toEqual([
    'crew_owner',
    'crew_owner_2',
    'crew_owner_3',
  ]);
  for (const [index, slot] of slots.entries())
    admin.servers.played[slot.remote_id] = new Set([String(index + 1)]);
  expect((await queueMembership(page, admin, 'sloop')).status).toBe('completed');
  expect(
    slots.map(
      (slot) =>
        admin.servers.users.jellyfin.find((user) => user.Id === slot.remote_id)?.Policy?.IsDisabled,
    ),
  ).toEqual([false, true, true]);
  await page.getByRole('button', { name: 'Open household timeline', exact: true }).click();
  const timeline = page.getByRole('dialog', { name: 'Household timeline for crew_owner' });
  await expect(timeline).toContainText('Sloop · Active · 1 account');
  await expect(timeline).toContainText('crew_owner_2');
  await expect(timeline).toContainText('Disabled by Jellyport');
  await expect(timeline).toContainText('Membership account operation');
  await expectContainedLayout(page);
  await timeline.getByRole('button', { name: 'Close dialog' }).click();
  expect((await queueMembership(page, admin, 'galleon')).status).toBe('completed');
  expect(
    [1, 2, 3].map((slot) => admin.app.jellyport.store.link(paidOwner, slot)?.remote_id),
  ).toEqual(slots.map((slot) => slot.remote_id));
  expect(
    slots.map(
      (slot) =>
        admin.servers.users.jellyfin.find((user) => user.Id === slot.remote_id)?.Policy?.IsDisabled,
    ),
  ).toEqual([false, false, false]);
  slots.forEach((slot, index) =>
    expect(admin.servers.played[slot.remote_id]).toEqual(new Set([String(index + 1)])),
  );
  const notice = page.locator('.toast-region');
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText(
    'Membership update queued. Follow account changes in Activity.',
  );
  await expect(notice).not.toContainText('Membership saved.');
  expect(await notice.evaluate((element) => getComputedStyle(element).position)).toBe('fixed');
  const action = page.getByRole('button', { name: 'Review membership update', exact: true });
  // Nearest-edge scrolling can leave a fractional pixel below the viewport
  // after the dialog restores focus. Center the control before checking its
  // entire area and testing that the notification does not intercept input.
  await action.evaluate((element) =>
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }),
  );
  await expect(action).toBeInViewport({ ratio: 1 });
  expect(
    await action.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
      );
      return hit === element || (hit !== null && element.contains(hit));
    }),
    'The primary membership action is reachable without a notification overlay.',
  ).toBe(true);
  const writesBeforeReview = admin.writes.length;
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  if (touch) await action.tap();
  else await action.click();
  const review = page.getByRole('dialog', { name: 'Review membership update', exact: true });
  await expect(review).toBeVisible();
  const dialogNotice = review.locator('.toast-region');
  await expect(dialogNotice).toHaveCount(1);
  await expect(page.locator('.toast-region')).toHaveCount(1);
  expect(await dialogNotice.evaluate((element) => getComputedStyle(element).position)).toBe(
    'static',
  );
  await review.getByRole('button', { name: 'Dismiss notification', exact: true }).click();
  await expect(page.locator('.toast-region')).toHaveCount(0);
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(review).toHaveCount(0);
  await expect(page.locator('.toast-region')).toHaveCount(0);
  expect(admin.writes).toHaveLength(writesBeforeReview);
});

test('Activity retains exact pending submissions across a report failure, later success and reload', async ({
  page,
  admin,
  mutations,
}) => {
  test.setTimeout(60_000);
  await page.goto('/#/memberships/accounts/list');
  await page.getByRole('button', { name: 'Add member', exact: true }).click();
  await chooseMember(page, 'crew_owner');
  await page.getByRole('checkbox', { name: 'Create missing Jellyfin accounts' }).check();
  await page.getByRole('combobox', { name: 'Membership tier', exact: true }).selectOption('sloop');
  await page.getByRole('button', { name: 'Review membership update', exact: true }).click();

  const lost: Array<{ id: string; receipt: string }> = [];
  const dropAccepted = (path: string) =>
    page.route(
      `**${path}`,
      async (route) => {
        const accepted = await route.fetch();
        expect(accepted.status()).toBe(202);
        const { job, id } = await accepted.json();
        lost.push({
          id: job?.id ?? id,
          receipt: route.request().headers()['x-jellyport-submission']!,
        });
        await route.abort();
      },
      { times: 1 },
    );
  const lostNotice = page.locator('.toast').filter({ hasText: 'Could not reach Jellyport.' });
  const acceptPath = '/api/memberships/workflow/accept';
  await dropAccepted(acceptPath);
  await page.getByRole('button', { name: 'Queue membership update', exact: true }).click();
  await expect(lostNotice).toBeVisible();
  await lostNotice.getByRole('button', { name: 'Dismiss notification' }).click();

  await navigate(page, 'Create account');
  const create = async (name: string) => {
    await page.getByRole('textbox', { name: 'Username', exact: true }).fill(name);
    await page
      .getByRole('main')
      .getByRole('button', { name: 'Create account', exact: true })
      .click();
  };
  await dropAccepted('/api/accounts');
  await create('lost-synthetic-account');
  await expect(lostNotice).toBeVisible();
  await create('later-synthetic-account');
  const details = page.getByRole('dialog', { name: 'Operation details' });
  await expect(details).toContainText('later-synthetic-account');
  await details.getByRole('button', { name: 'Close dialog' }).click();

  expect(lost).toHaveLength(2);
  expect(lost.every(({ receipt }) => /^[a-f\d-]{36}$/.test(receipt))).toBe(true);
  expect(
    await page.evaluate(() => sessionStorage.getItem('jellyport:pending-operation-receipts')),
  ).toBe(JSON.stringify(lost.map(({ receipt }) => receipt).reverse()));
  await page.reload();
  await navigate(page, 'Activity');
  const pending = page.getByRole('heading', { name: 'Pending submissions', exact: true });
  const findOperations = page.getByRole('button', { name: /^Find operation/ });
  await expect(pending).toBeVisible();
  await expect(findOperations).toHaveCount(2);
  const first = lost[0]!;
  const latest = await admin.client.get('/api/jobs/receipts/latest');
  expect(latest.ok()).toBe(true);
  expect(lost.map(({ id }) => id)).not.toContain((await latest.json()).job_id);
  const findFirst = page.getByRole('button', {
    name: `Find operation ending in ${first.receipt.slice(-8)}`,
    exact: true,
  });
  await page.route(`**/api/jobs/${first.id}`, (route) => route.abort(), { times: 1 });
  const failedDetail = page.waitForEvent(
    'requestfailed',
    (request) => new URL(request.url()).pathname === `/api/jobs/${first.id}`,
  );
  const firstLookup = page.waitForResponse(
    (response) => new URL(response.url()).pathname === `/api/jobs/receipts/${first.receipt}`,
  );
  await findFirst.click();
  expect(await (await firstLookup).json()).toEqual({ job_id: first.id });
  expect((await failedDetail).method()).toBe('GET');
  await expect(lostNotice).toBeVisible();
  await expect(details).toHaveCount(0);

  await page.reload();
  await expect(pending).toBeVisible();
  await expect(findOperations).toHaveCount(2);
  for (const [{ id, receipt }, username, findOperation] of [
    [first, 'crew_owner', findFirst],
    [
      lost[1]!,
      'lost-synthetic-account',
      page.getByRole('button', { name: 'Find operation', exact: true }),
    ],
  ] as const) {
    const lookup = page.waitForResponse(
      (response) => new URL(response.url()).pathname === `/api/jobs/receipts/${receipt}`,
    );
    await findOperation.click();
    expect(await (await lookup).json()).toEqual({ job_id: id });
    await expect(details).toContainText(username);
    await details.getByRole('button', { name: 'Close dialog' }).click();
  }
  expect(
    await page.evaluate(() => sessionStorage.getItem('jellyport:pending-operation-receipts')),
  ).toBeNull();
  await expect(pending).toHaveCount(0);
  expect(mutations.filter((request) => request === `POST ${acceptPath}`)).toHaveLength(1);
  expect(
    admin.app.jellyport.store
      .jobs()
      .filter(({ kind }) => kind === 'membership')
      .map(({ id }) => id),
  ).toEqual([lost[0]!.id]);
});

test('canceling the inbox fetch in the browser cancels stalled authorization', async ({
  page,
  admin,
}) => {
  await page.goto('/health');
  let entered!: () => void;
  let release!: () => void;
  let upstreamAborted = false;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  admin.onNextSessionValidation(async (signal) => {
    signal?.addEventListener(
      'abort',
      () => {
        upstreamAborted = true;
        release();
      },
      { once: true },
    );
    entered();
    await blocked;
  });

  const result = page.evaluate(async () => {
    const controller = new AbortController();
    window.addEventListener('cancel-inbox-fixture', () => controller.abort(), { once: true });
    try {
      return (await fetch('/api/overview/inbox', { signal: controller.signal })).status;
    } catch (error) {
      return error instanceof Error ? error.name : 'Fetch failed';
    }
  });
  try {
    await pending;
    await page.evaluate(() => window.dispatchEvent(new Event('cancel-inbox-fixture')));
    expect(await result).toBe('AbortError');
    await expect.poll(() => upstreamAborted, { timeout: 3000 }).toBe(true);
    expect((await admin.client.get('/api/jobs/live')).status()).toBe(200);
  } finally {
    release();
  }
  await page.goto('/#/overview');
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
});

test('subscription review provisions the trusted tier for an opted-in member and ignoring a later cancellation preserves access', async ({
  page,
  admin,
  mutations,
}) => {
  // Membership approval alone is entitlement-only. This scenario separately
  // covers provisioning after the owner explicitly opts into Jellyfin.
  await admin.app.jellyport.service.setMembershipAccess({
    discord_user_id: paidOwner,
    access_mode: 'subscription',
    tier_id: 'sloop',
    provision_jellyfin: true,
  });
  await admin.app.jellyport.service.recordSubscription({
    id: 'synthetic-subscribe',
    action: 'subscribe',
    discord_user_id: paidOwner,
    username: 'crew_owner',
    source: 'mee6_message',
    detail: 'Sloop Crewman Plan',
  });
  await page.goto('/#/subscriptions');
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Process subscription', exact: true });
  await expect(review).toContainText('Sloop Crewman Plan');
  expect(admin.writes).toEqual([]);
  await review.getByRole('button', { name: 'Apply subscription', exact: true }).click();
  await expect
    .poll(() => admin.app.jellyport.store.subscription('synthetic-subscribe')?.status, {
      timeout: 15_000,
    })
    .toBe('applied');
  const link = admin.app.jellyport.store.link(paidOwner)!;
  expect(admin.servers.users.jellyfin.find((user) => user.Id === link.remote_id)?.Name).toBe(
    'crew_owner',
  );
  const jobId = admin.app.jellyport.store.subscription('synthetic-subscribe')!.job_id!;
  expect((await (await admin.client.get(`/api/jobs/${jobId}`)).json()).status).toBe('completed');
  await admin.app.jellyport.service.recordSubscription({
    id: 'synthetic-cancel',
    action: 'cancel',
    discord_user_id: paidOwner,
    username: 'crew_owner',
    source: 'mee6_message',
  });
  await page.getByRole('button', { name: 'Refresh events', exact: true }).click();
  await page.getByRole('button', { name: 'Ignore', exact: true }).click();
  await expect
    .poll(() => admin.app.jellyport.store.subscription('synthetic-cancel')?.status)
    .toBe('ignored');
  expect(
    admin.servers.users.jellyfin.find((user) => user.Id === link.remote_id)?.Policy?.IsDisabled,
  ).toBe(false);
  expect(
    mutations.filter((request) => request === 'POST /api/subscriptions/synthetic-subscribe/apply'),
  ).toHaveLength(1);
});

test('a manually flagged Family account is preserved when a reviewed cancellation disables its paid siblings', async ({
  page,
  admin,
}) => {
  const initial = await admin.app.jellyport.service.provisionMembership(paidOwner, 'galleon');
  await admin.app.jellyport.service.jobTasks.get(initial.id);
  expect(admin.app.jellyport.service.getJob(initial.id).status).toBe('completed');
  const slots = [1, 2, 3].map((slot) => admin.app.jellyport.store.link(paidOwner, slot)!);
  const family = slots[2]!;
  admin.servers.played[family.remote_id] = new Set(['3']);
  admin.writes.length = 0;
  await page.goto('/#/users');
  await page.getByRole('searchbox', { name: 'Search users', exact: true }).fill('crew_owner_3');
  await page.getByRole('button', { name: 'Manage crew_owner', exact: true }).click();
  await page.getByRole('tab', { name: 'Family & notes', exact: true }).click();
  const profile = page.getByRole('dialog', { name: 'Manage @crew_owner', exact: true });
  await profile
    .getByRole('combobox', { name: 'Media account', exact: true })
    .selectOption({ label: 'Jellyfin: crew_owner_3' });
  await profile.getByRole('checkbox', { name: 'Family account', exact: true }).check();
  await profile
    .getByRole('textbox', { name: 'Owner name', exact: true })
    .fill('Synthetic family member');
  await profile
    .getByRole('textbox', { name: 'Private owner notes', exact: true })
    .fill('Synthetic private account note');
  await profile.getByRole('button', { name: 'Save family and owner notes', exact: true }).click();
  await expect(profile).toHaveCount(0);
  expect(
    admin.app.jellyport.service.profiles.get(
      'jellyfin',
      family.remote_id,
      admin.app.jellyport.store.settings(),
    ),
  ).toMatchObject({
    family: true,
    owner_name: 'Synthetic family member',
    notes: 'Synthetic private account note',
  });
  await expect(page.getByRole('table')).not.toContainText('Synthetic private account note');
  expect(admin.writes).toEqual([]);
  await admin.app.jellyport.service.recordSubscription({
    id: 'synthetic-family-cancel',
    action: 'cancel',
    discord_user_id: paidOwner,
    username: 'crew_owner',
    source: 'mee6_message',
  });
  await navigate(page, 'Memberships');
  await page.getByRole('tab', { name: /^Events/ }).click();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  const review = page.getByRole('dialog', { name: 'Process cancellation', exact: true });
  await expect(review).toContainText('Accounts, passwords, and watch history are preserved');
  await review.getByRole('button', { name: 'Disable linked accounts now', exact: true }).click();
  await expect
    .poll(() => admin.app.jellyport.store.subscription('synthetic-family-cancel')?.status)
    .toBe('applied');
  expect(
    slots.map(
      (slot) =>
        admin.servers.users.jellyfin.find((user) => user.Id === slot.remote_id)?.Policy?.IsDisabled,
    ),
  ).toEqual([true, true, false]);
  expect(admin.servers.played[family.remote_id]).toEqual(new Set(['3']));
  expect(admin.writes.every((write) => write.id !== family.remote_id)).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await navigate(page, 'Users');
  await page.getByRole('searchbox', { name: 'Search users', exact: true }).fill('crew_owner');
});

test('unsubmitted editor drafts survive main navigation and Back but disappear after administrator sign-out', async ({
  page,
  admin,
  mutations,
}) => {
  await page.goto('/#/settings/media/emby');
  const serverUrl = page.getByLabel('Server URL', { exact: true }).filter({ visible: true });
  await serverUrl.fill('http://unsubmitted.example.invalid');
  await navigate(page, 'Account roles');
  await page.getByRole('button', { name: 'Create role', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Role name', exact: true })
    .fill('Unsubmitted browser role');
  await navigate(page, 'Settings');
  await expect(serverUrl).toHaveValue('http://unsubmitted.example.invalid');
  expect(admin.app.jellyport.store.settings().emby_url).toBe('http://emby.example.invalid');
  await page.goBack();
  await expect(page.getByRole('textbox', { name: 'Role name', exact: true })).toHaveValue(
    'Unsubmitted browser role',
  );
  const toggle = page.getByRole('button', { name: 'Toggle navigation', exact: true });
  if (await toggle.isVisible()) await toggle.click();
  await page
    .getByRole('complementary', { name: 'Main navigation', exact: true })
    .getByRole('button', { name: 'Sign out', exact: true })
    .click();
  await page.getByRole('textbox', { name: 'Jellyfin username', exact: true }).fill('admin');
  await page.getByLabel('Jellyfin password', { exact: true }).fill('synthetic-admin-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Role name', exact: true })).toHaveValue('');
  await navigate(page, 'Settings');
  await expect(serverUrl).toHaveValue('http://emby.example.invalid');
  expect(mutations).toEqual(['POST /api/logout', 'POST /api/login']);
  expect(
    await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })),
  ).toEqual({ local: {}, session: {} });
});

test('reduced motion removes spinner and status animation while leaving loading feedback readable', async ({
  page,
  admin,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/overview', async (route) => {
    await blocked;
    await route.continue();
  });
  try {
    await page.goto('/#/overview');
    const status = page.getByRole('status');
    await expect(status).toContainText('Loading');
    await expect(page.locator('.spinner')).toBeVisible();
    expect(
      await page.locator('.spinner').evaluate((element) => getComputedStyle(element).animationName),
    ).toBe('none');
  } finally {
    release();
  }
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  await expectContainedLayout(page);
  expect(admin.writes).toEqual([]);
});

test('an existing one-account owner can keep a three-slot allowance without provisioning Jellyfin extras', async ({
  page,
  admin,
}) => {
  const existing = {
    Id: 'j-optout-crew',
    Name: 'crew_owner',
    Policy: { IsAdministrator: false, IsDisabled: false },
    Configuration: {},
  };
  admin.servers.users.jellyfin.push(existing);
  admin.app.jellyport.store.saveLink(paidOwner, existing.Name, existing.Id, false, 1);
  await admin.app.jellyport.service.setMembershipAccess({
    discord_user_id: paidOwner,
    access_mode: 'subscription',
    tier_id: 'galleon',
    provision_jellyfin: false,
  });
  const initialUsers = structuredClone(admin.servers.users.jellyfin);
  await page.goto('/#/memberships/accounts/list');
  await page.getByRole('button', { name: 'Manage membership for crew_owner', exact: true }).click();
  await expect(
    page.getByRole('checkbox', { name: 'Create missing Jellyfin accounts' }),
  ).not.toBeChecked();
  const submitted = page.waitForRequest(
    (request) =>
      new URL(request.url()).pathname === '/api/memberships/workflow/accept' &&
      request.method() === 'POST',
  );
  expect((await queueMembership(page, admin, 'galleon')).status).toBe('completed');
  expect((await submitted).postDataJSON()).toEqual({ review_token: expect.any(String) });
  expect(
    admin.app.jellyport.service.memberships.get(paidOwner, admin.app.jellyport.store.settings()),
  ).toMatchObject({ account_limit: 3, provision_jellyfin: false });
  expect(admin.servers.users.jellyfin).toEqual(initialUsers);
  expect(admin.app.jellyport.store.linksForMember(paidOwner)).toHaveLength(1);
  expect(admin.writes).toEqual([]);
  expect(admin.stateWrites).toEqual([]);
  expect(admin.createdCredentials).toEqual([]);
});

test('both the proposed and an edited username explain a missing MEE6 tier before any account starts', async ({
  page,
  admin,
}) => {
  const { service, store } = admin.app.jellyport;
  const guild = '900000000000000001',
    tier = '900000000000000002',
    verified = '900000000000000003',
    tos = '900000000000000004';
  store.saveSettings({
    ...store.settings(),
    discord_enabled: true,
    discord_guild_id: guild,
    new_subscriber_source: 'mee6_roles',
    auto_create_new_subscribers: true,
    auto_provision: true,
    onboarding_roles: {
      guild_id: guild,
      verified_role_id: verified,
      tos_role_id: tos,
      tiers: [{ role_id: tier, tier_id: 'sloop' }],
    },
  });
  const authority = discordAuthority(store.settings());
  service.bot!.authority = () => authority;
  service.bot!.onboardingMember = async (id) => ({
    id,
    username: 'family_guest',
    roles: [verified, tos],
  });
  await page.goto('/#/accounts');
  const recipient = page.getByRole('searchbox', { name: 'Discord member (optional)' });
  await recipient.fill('family_guest');
  const review = () =>
    page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/accounts/review',
    );
  const pending = review();
  await page.getByRole('button', { name: 'Select @family_guest' }).click();
  const username = page.getByRole('textbox', { name: 'Username', exact: true });
  await expect(username).toHaveValue('family_guest');
  const submit = page
    .getByRole('main')
    .getByRole('button', { name: 'Create account', exact: true });
  const denied = async (response: Response) => {
    expect(response.status()).toBe(400);
    await expect(page.getByText(/Verify @family_guest’s paid tier/)).toBeVisible();
    await expect(submit).toBeDisabled();
  };
  await denied(await pending);
  const edited = review();
  await username.fill('alternate_guest');
  await denied(await edited);
  expect(store.jobs()).toEqual([]);
  expect(admin.createdCredentials).toEqual([]);
  expect(admin.writes).toEqual([]);
});
