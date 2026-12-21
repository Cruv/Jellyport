import { test, expect } from '@playwright/test';
import { navigate } from './fixtures';
import { startCommunity } from '../tests-ts/fixtures/community';
import { walkFromEmpty } from './community-walk';

test.use({ trace: 'off', screenshot: 'off' });

for (const custom of [false, true]) {
  test(
    'from empty, manually deliver an account with ' +
      (custom ? 'a custom' : 'the Discord') +
      ' name',
    async ({ page }, info) => {
      const f = await startCommunity();
      try {
        const { gateway, signIn } = f;
        const { sloop, verified, tos } = gateway.ids;
        const owner = gateway.join('newmember', [sloop, verified, tos], { silent: true });
        const record = await walkFromEmpty(page, f, info, false);
        await navigate(page, 'Create account');
        await page.getByRole('searchbox', { name: 'Discord member (optional)' }).fill('newmember');
        await page.getByRole('button', { name: 'Select @newmember' }).click();
        const name = custom ? 'RiverGuest' : 'newmember';
        if (custom) await page.getByLabel('Username', { exact: true }).fill(name);
        await page
          .getByRole('main')
          .getByRole('button', { name: 'Create account', exact: true })
          .click();
        await expect.poll(() => gateway.messages.length, { timeout: 10000 }).toBe(1);
        expect(gateway.messages[0]!.recipient).toBe(owner);
        expect(await signIn(gateway.messages[0]!)).toBe(name);
        const cost = await record(custom ? 'Custom name and delivery' : 'Create and deliver');
        expect(cost).toBeGreaterThanOrEqual(custom ? 5 : 4);
        expect(cost).toBeLessThanOrEqual(custom ? 6 : 5);
      } finally {
        await f.close();
      }
    },
  );
}

test('from empty, a Galleon household adds two children to a migrated primary', async ({
  page,
}, info) => {
  const f = await startCommunity();
  try {
    const { gateway, signIn, media } = f;
    const { galleon, verified, tos } = gateway.ids;
    const owner = gateway.join('crew007', [galleon, verified, tos], { silent: true });
    const names = ['crew007', 'kid_ava', 'kid_ben'];
    media.users.emby = names.map((Name, i) => {
      const Id = 'source' + i;
      media.played[Id] = new Set(i === 1 ? ['1', '2', '3'] : ['3']);
      return {
        Name,
        Id,
        Policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true },
      };
    });
    const record = await walkFromEmpty(page, f, info);
    await page.getByRole('button', { name: 'Approve & migrate 1 match', exact: true }).click();
    await expect.poll(() => gateway.messages.length, { timeout: 10000 }).toBe(1);
    expect(await signIn(gateway.messages[0]!)).toBe(names[0]);
    expect(await record('Migrate household primary')).toBe(1);
    for (const name of names.slice(1))
      await page.getByRole('checkbox', { name: 'Select ' + name, exact: true }).check();
    await page.getByRole('button', { name: 'Preview migration (2)' }).click();
    const review = page.getByRole('dialog', { name: 'Review your migration' });
    await review.getByRole('searchbox', { name: 'Discord owner', exact: true }).fill('crew007');
    await review.getByRole('button', { name: 'Select @crew007' }).click();
    for (const [i, name] of names.slice(1).entries()) {
      await expect(
        review.getByRole('combobox', { name: 'Membership account slot for ' + name, exact: true }),
      ).toHaveValue(String(i + 2));
    }
    const submission = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/migrations' && r.request().method() === 'POST',
    );
    await review.getByRole('button', { name: 'Start migration', exact: true }).click();
    expect((await submission).status()).toBe(202);
    await expect.poll(() => gateway.messages.length, { timeout: 10000 }).toBe(3);
    expect(gateway.messages.every((m) => m.recipient === owner)).toBe(true);
    expect((await Promise.all(gateway.messages.map(signIn))).sort()).toEqual(names.slice().sort());
    for (const [i, name] of names.entries()) {
      const account = media.users.jellyfin.find((u) => u.Name === name)!;
      expect(media.played[account.Id]).toEqual(media.played['source' + i]);
    }
    expect(await record('Add two children and deliver both passwords')).toBe(6);
    await review.getByRole('heading').first().waitFor({ state: 'hidden' });
    const report = page.getByRole('dialog', { name: 'Migration details' });
    await report.getByRole('button', { name: 'Close', exact: true }).click();
    await navigate(page, 'Users');
    await page.getByRole('searchbox', { name: 'Search users', exact: true }).fill('crew007');
    const manage = page
      .getByRole('row')
      .filter({ hasText: '@crew007' })
      .getByRole('button', { name: /^Manage / });
    await expect(manage).toBeVisible();
    await record('Close report, open Users and find household');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const policies = () =>
      [...media.users.emby, ...media.users.jellyfin]
        .filter((u) => names.includes(u.Name))
        .map((u) => u.Policy?.IsDisabled);
    await manage.click();
    await button('Disable household').click();
    await expect(
      page.getByRole('list', { name: 'Accounts to disable' }).getByRole('listitem'),
    ).toHaveCount(6);
    expect(policies()).toEqual(Array(6).fill(false));
    await button('Confirm disable').click();
    await expect.poll(policies).toEqual(Array(6).fill(true));
    await expect(manage).toBeVisible();
    expect(await record('Disable all six linked accounts')).toBe(3);
    await manage.click();
    await button('Enable household').click();
    await expect.poll(policies).toEqual(Array(6).fill(false));
    expect(await record('Restore the Galleon household')).toBe(2);
    expect(gateway.messages.length).toBe(3);
  } finally {
    await f.close();
  }
});

test('from empty, existing paid members approved together and one blocked message resent', async ({
  page,
}, info) => {
  const f = await startCommunity();
  try {
    const { gateway, signIn, creates } = f;
    const { sloop, verified, tos } = gateway.ids;
    const [one, two] = ['existing1', 'existing2'].map((name) =>
      gateway.join(name, [sloop, verified, tos], { silent: true }),
    ) as [string, string];
    const record = await walkFromEmpty(page, f, info);
    await navigate(page, 'Memberships');
    await expect(page.getByText('2 members already qualify', { exact: true })).toBeVisible();
    expect(creates).toEqual([]);
    expect(gateway.messages.length).toBe(0);
    await record('Open Memberships with already qualified members');
    const approval = page.waitForResponse(
      (r) => r.url().endsWith('/api/discord/role-review') && r.request().method() === 'POST',
    );
    gateway.refused.add(two);
    await page.getByRole('button', { name: 'Approve and welcome' }).click();
    const response = await approval;
    expect(response.status()).toBe(200);
    await expect.poll(() => gateway.messages.length, { timeout: 15000 }).toBe(2);
    const accepted = gateway.messages.find((x) => x.recipient === one)!;
    expect(accepted.outcome).toBe('accepted');
    expect(await signIn(accepted)).toBe('existing1');
    expect(gateway.messages.find((x) => x.recipient === two)?.outcome).toBe('refused');
    expect(creates.slice().sort()).toEqual(['existing1', 'existing2']);
    await expect
      .poll(() =>
        f.app.jellyport.store.jobs().every((job) => !['queued', 'running'].includes(job.status)),
      )
      .toBe(true);
    expect(await record('Approve both previously eligible people')).toBe(1);
    await page.getByRole('tab', { name: /Events/ }).click();
    const failed = page.getByRole('row').filter({ hasText: 'existing2' });
    await failed.getByRole('button', { name: /operation/i }).click();
    const resend = page.getByRole('button', { name: 'Resend private message', exact: true });
    await expect(resend).toBeVisible();
    await record('Open the failed private delivery');
    gateway.refused.delete(two);
    await resend.click();
    await expect.poll(() => gateway.messages.length, { timeout: 10000 }).toBe(3);
    const sent = gateway.messages[2]!;
    expect(sent.recipient).toBe(two);
    expect(sent.outcome).toBe('accepted');
    expect(await signIn(sent)).toBe('existing2');
    expect(creates.length).toBe(2);
    expect(await record('Resend to the intended member')).toBe(1);
    await expect(resend).toHaveCount(0);
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Events 0', exact: true })).toBeVisible();
    await expect(failed).toHaveCount(0);
  } finally {
    await f.close();
  }
});
