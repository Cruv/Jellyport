import type { Locator } from '@playwright/test';
import { test, expect, paidOwner, expectContainedLayout } from './media-admin-fixtures';
import { STRIPE_API_VERSION, STRIPE_INVOICE_PERMISSION_MESSAGE } from '../server/stripe-client';

test('a cached Stripe connection cannot grant new access after losing invoice permission, and a reviewed retry skips the existing account', async ({
  page,
  admin,
}, info) => {
  const { store, stripe, service } = admin.app.jellyport;
  const now = Math.floor(Date.now() / 1000);
  let invoicesAllowed = true;
  const reads: Array<{ path: string; status: number; subscription: string | null }> = [];
  const json = (data: unknown[], status = 200) =>
    new Response(
      JSON.stringify(
        status === 200
          ? { object: 'list', has_more: false, data }
          : {
              error: {
                type: 'invalid_request_error',
                code: 'more_permissions_required',
                message: 'synthetic private upstream details',
              },
            },
      ),
      { status, headers: { 'content-type': 'application/json' } },
    );
  admin.setStripeHttpTransport(async (address, init) => {
    const url = new URL(address);
    // This transport never fetches a network URL. Only the six documented
    // read-only Stripe paths receive synthetic HTTP responses.
    expect(url.origin).toBe('https://api.stripe.com');
    expect([
      '/v1/customers',
      '/v1/checkout/sessions',
      '/v1/subscriptions',
      '/v1/products',
      '/v1/prices',
      '/v1/invoices',
    ]).toContain(url.pathname);
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer rk_live_syntheticBrowserOnly123',
      'Stripe-Version': STRIPE_API_VERSION,
    });
    const status = url.pathname === '/v1/invoices' && !invoicesAllowed ? 403 : 200;
    reads.push({ path: url.pathname, status, subscription: url.searchParams.get('subscription') });
    if (status === 403) return json([], 403);
    if (url.pathname === '/v1/subscriptions')
      return json([
        {
          id: 'sub_Permission',
          object: 'subscription',
          livemode: true,
          customer: {
            id: 'cus_Permission',
            object: 'customer',
            livemode: true,
            name: 'Synthetic subscriber',
            email: 'subscriber@example.test',
            metadata: {},
          },
          created: now - 90 * 86400,
          status: 'active',
          collection_method: 'charge_automatically',
          cancel_at_period_end: false,
          pause_collection: null,
          metadata: {},
          latest_invoice: 'in_Permission',
          items: {
            has_more: false,
            data: [
              {
                id: 'si_Permission',
                quantity: 1,
                current_period_start: now - 86400,
                current_period_end: now + 29 * 86400,
                price: { id: 'price_Permission', product: 'prod_Permission' },
              },
            ],
          },
        },
      ]);
    if (url.pathname === '/v1/products')
      return json([
        {
          id: 'prod_Permission',
          object: 'product',
          livemode: true,
          name: 'Synthetic crew plan',
          active: true,
        },
      ]);
    if (url.pathname === '/v1/prices')
      return json([{ id: 'price_Permission', object: 'price', livemode: true }]);
    if (url.pathname === '/v1/invoices') {
      expect(url.searchParams.get('limit')).toBe('1');
      if (url.searchParams.has('subscription')) {
        expect(url.searchParams.get('subscription')).toBe('sub_Permission');
        expect(url.searchParams.get('status')).toBe('paid');
      }
      return json([
        {
          id: 'in_Permission',
          object: 'invoice',
          livemode: true,
          status: 'paid',
          amount_remaining: 0,
          customer: 'cus_Permission',
          created: now - 86400,
          status_transitions: { paid_at: now - 86400 + 1 },
          parent: {
            type: 'subscription_details',
            subscription_details: { subscription: 'sub_Permission' },
          },
          lines: {
            has_more: false,
            data: [
              {
                id: 'il_Permission',
                object: 'line_item',
                livemode: true,
                quantity: 1,
                parent: {
                  type: 'subscription_item_details',
                  subscription_item_details: {
                    subscription: 'sub_Permission',
                    subscription_item: 'si_Permission',
                    proration: false,
                  },
                },
                pricing: {
                  type: 'price_details',
                  price_details: { price: 'price_Permission', product: 'prod_Permission' },
                },
                period: { start: now - 86400, end: now + 29 * 86400 },
              },
            ],
          },
        },
      ]);
    }
    return json([]);
  });
  for (const user of admin.servers.users.emby)
    user.Policy = { ...user.Policy, IsAdministrator: false, IsDisabled: false };
  admin.servers.users.emby.find((user) => user.Id === 'e-alex')!.Name = 'media_crew';
  admin.servers.users.emby.find((user) => user.Id === 'e-river')!.Name = 'media_crew_2';
  admin.servers.users.jellyfin.find((user) => user.Id === 'j-river')!.Name = 'media_crew_2';
  store.saveSettings({
    ...store.settings(),
    discord_enabled: true,
    discord_guild_id: '333333333333333333',
    new_subscriber_source: 'stripe',
  });
  await stripe.configure({
    expected_revision: stripe.status().revision,
    api_key: 'rk_live_syntheticBrowserOnly123',
    sync_enabled: false,
    automation_enabled: false,
  });
  await stripe.sync();
  await stripe.configure({
    expected_revision: stripe.status().revision,
    sync_enabled: false,
    automation_enabled: false,
    price_tiers: [{ price_id: 'price_Permission', tier_id: 'brigantine' }],
  });
  await stripe.linkCustomer({
    customer_id: 'cus_Permission',
    discord_user_id: paidOwner,
    expected_revision: stripe.status().revision,
  });
  // Existing installations can retain a complete customer cache from before
  // the invoice permission became required. Remove only that synthetic scope.
  invoicesAllowed = false;
  reads.length = 0;
  const originalAccounts = structuredClone(admin.servers.users.jellyfin);
  const accepted: unknown[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/migrations')
      accepted.push(request.postDataJSON());
  });
  await page.goto('/#/migrate');
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  const activate = async (control: Locator) => {
    if (touch) await control.tap();
    else await control.click();
  };
  await page.getByRole('checkbox', { name: 'Use saved Emby snapshot', exact: true }).uncheck();
  for (const name of ['media_crew', 'media_crew_2'])
    await page.getByRole('checkbox', { name: `Select ${name}`, exact: true }).check();
  await activate(page.getByRole('button', { name: 'Preview migration (2)', exact: true }));
  const review = page.getByRole('dialog', { name: 'Review your migration', exact: true });
  await review.getByRole('searchbox', { name: 'Discord owner', exact: true }).fill('crew_owner');
  await activate(review.getByRole('button', { name: 'Select @crew_owner', exact: true }));
  const start = review.getByRole('button', { name: 'Start migration' });
  await expect(start).toBeEnabled();
  expect(reads).toEqual([]);
  const submit = async () => {
    const accepted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/migrations' &&
        response.request().method() === 'POST',
    );
    await activate(start);
    const response = await accepted;
    expect(response.status()).toBe(202);
    const { id } = await response.json();
    await expect.poll(() => store.job(id)?.finished_at, { timeout: 15000 }).toBeTruthy();
    return store.job(id)!;
  };
  const failed = await submit();
  expect(failed.status).toBe('partial');
  expect(failed.results).toMatchObject([
    { source_user_id: 'e-alex', status: 'failed' },
    { source_user_id: 'e-river', status: 'completed', created: false },
  ]);
  expect(reads).toContainEqual({
    path: '/v1/invoices',
    status: 403,
    subscription: 'sub_Permission',
  });
  const denied = await stripe.reviewMembership(paidOwner);
  expect(denied.proof).toBeUndefined();
  expect(stripe.status().linked_customer_count).toBe(1);
  expect(store.membershipRecords()).toEqual([]);
  expect(store.jobs()).toHaveLength(1);
  expect(accepted).toHaveLength(1);
  expect(admin.servers.users.jellyfin).toEqual(originalAccounts);
  expect(admin.createdCredentials).toEqual([]);
  expect(admin.writes).toEqual([]);
  expect(admin.servers.played['j-river']).toEqual(new Set(['1', '2']));
  const existingWrites = admin.stateWrites.filter(({ user }) => user === 'j-river');
  const details = page.getByRole('dialog', { name: 'Migration details' });
  const retry = details.getByRole('button', { name: 'Review remaining accounts' });
  await expect(retry).toBeVisible();
  await expectContainedLayout(page);
  await page.screenshot({
    path: info.outputPath('invoice-permission-migration-result.png'),
    fullPage: true,
  });

  // Repair the connection in another tab without losing the accepted operation.
  const settings = await page.context().newPage();
  try {
    await settings.goto(`${admin.url}/#/settings/stripe`);
    await settings.getByRole('button', { name: 'Test & sync Stripe', exact: true }).click();
    await expect(
      settings.getByText(STRIPE_INVOICE_PERMISSION_MESSAGE, { exact: true }),
    ).toBeVisible();
    expect(stripe.status().last_error).toBe(STRIPE_INVOICE_PERMISSION_MESSAGE);
    expect(stripe.status().subscription_count).toBe(1);
    expect(
      reads.some(
        (read) => read.path === '/v1/invoices' && read.subscription === null && read.status === 403,
      ),
    ).toBe(true);
    const revision = stripe.status().revision;
    invoicesAllowed = true;
    await settings.getByRole('button', { name: 'Test & sync Stripe', exact: true }).click();
    await expect.poll(() => stripe.status().revision).not.toBe(revision);
    expect(stripe.status().last_error).toBeNull();
  } finally {
    await settings.close();
  }
  await page.bringToFront();
  const beforeRecovery = reads.length;
  await activate(retry);
  await expect(review.locator('.preview-user')).toHaveCount(1);
  await expect(review.locator('.preview-user-header strong')).toHaveText('media_crew');
  await expect(start).toBeEnabled();
  await expectContainedLayout(page);
  await page.screenshot({
    path: info.outputPath('invoice-permission-recovered-account.png'),
    fullPage: true,
  });
  const retried = await submit();
  expect(retried.follow_up_job_id).toBe(failed.id);
  expect(retried.results).toMatchObject([
    { source_user_id: 'e-alex', created: true, discord_delivery: 'sent' },
  ]);
  expect(reads.slice(beforeRecovery)).toContainEqual({
    path: '/v1/invoices',
    status: 200,
    subscription: 'sub_Permission',
  });
  expect(admin.createdCredentials.map(({ username }) => username)).toEqual(['media_crew']);
  expect(admin.stateWrites.filter(({ user }) => user === 'j-river')).toEqual(existingWrites);
  expect(store.linksForMember(paidOwner).map(({ membership_slot }) => membership_slot)).toEqual([
    1, 2,
  ]);
  expect(stripe.status().linked_customer_count).toBe(1);
  expect(service.memberships.get(paidOwner, store.settings())).toBeNull();
  expect(store.jobs()).toHaveLength(2);
  expect(accepted).toHaveLength(2);
  expect(await page.locator('body').textContent()).not.toContain(
    'synthetic private upstream details',
  );
});
