import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { startCommunity, stripeMatchTransport } from '../tests-ts/fixtures/community';
import { walkFromEmpty } from './community-walk';
import { navigate } from './fixtures';

test.use({ trace: 'off', screenshot: 'off' });
test('from empty, 91 subscriptions produce 59 verified links, one bulk confirmation and 12 manual matches', async ({
  page,
}, info) => {
  const roster: { id: string; username: string }[] = [];
  const fixture = await startCommunity({ stripeTransport: stripeMatchTransport(roster) });
  try {
    const { gateway, app, creates } = fixture;
    const { sloop, verified, tos } = gateway.ids;
    for (let i = 0; i < 91; i++) {
      const username = 'sailor' + i;
      const id = gateway.join(username, [sloop, verified, tos], { silent: true });
      roster.push({ id, username });
    }
    const record = await walkFromEmpty(page, fixture, info);
    await navigate(page, 'Settings');
    await page.getByRole('tab', { name: 'Stripe', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Stripe subscriptions' })).toBeVisible();
    expect(await record('Open Stripe from Migrate')).toBe(info.project.name === 'desktop' ? 2 : 3);

    const key = page.getByLabel('Restricted Stripe API key');
    await key.fill('rk_test_' + randomUUID().replaceAll('-', ''));
    await page.getByRole('button', { name: 'Save Stripe settings' }).click();
    await expect(page.getByText('Test restricted key saved', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Test & sync Stripe' }).click();
    await expect(page.getByText('91 subscriptions', { exact: true })).toBeVisible();
    expect(await record('Connect Stripe and sync 91 subscriptions')).toBe(3);

    const verify = async (count: number) => {
      await expect(page.getByText(count + ' customers linked', { exact: true })).toBeVisible();
      const links = app.jellyport.stripe.subscriptions();
      expect(links).toHaveLength(roster.length);
      expect(new Map(links.map((s) => [s.customer_id, s.linked_discord_id]))).toEqual(
        new Map(roster.map(({ id }, i) => ['cus_' + i, i < count ? id : null])),
      );
    };
    await verify(59);
    const bulk = page.getByRole('button', { name: 'Confirm 20 matches', exact: true });
    const manual = page.getByRole('button', { name: /^Link Customer / });
    await expect(bulk).toBeEnabled();
    await expect(manual).toHaveCount(12);
    await expect(page.getByRole('button', { name: /^Edit Customer / })).toHaveCount(20);
    await expect(page.getByText('@sailor59', { exact: true })).toBeVisible();
    expect(await record('Link 59 verified Discord IDs')).toBe(0);

    await bulk.click();
    await verify(79);
    await expect(bulk).toHaveCount(0);
    await expect(manual).toHaveCount(12);
    expect(await record('Confirm 20 proposed matches')).toBe(1);

    const label = 'Link Customer 79';
    await page.getByRole('button', { name: label, exact: true }).click();
    const review = page.getByRole('dialog', { name: label, exact: true });
    await review.getByRole('searchbox', { name: 'Discord member' }).fill('sailor79');
    await review.getByRole('button', { name: 'Select @sailor79', exact: true }).click();
    await review.getByRole('button', { name: 'Save link' }).click();
    await verify(80);
    await expect(manual).toHaveCount(11);
    expect(await record('Link one of 12 unmatched customers manually')).toBe(4);
    expect(creates).toEqual([]);
    expect(gateway.messages.length).toBe(0);
    expect(app.jellyport.store.jobs()).toEqual([]);
  } finally {
    await fixture.close();
  }
});
