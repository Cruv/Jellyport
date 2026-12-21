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
  } finally {
    await f.close();
  }
});
