import { test, expect, paidOwner, expectContainedLayout } from './media-admin-fixtures';

test('subscriber role cleanup can remove expired roles while media automation stays off', async ({
  page,
  admin,
  mutations,
}, info) => {
  const { store, stripe, service } = admin.app.jellyport;
  const subscriberRole = '444444444444444444';
  const communityRole = '555555555555555555';
  let roles = [subscriberRole, communityRole];
  const removals: Array<{ id: string; role: string }> = [];
  const beforeAccounts = structuredClone(admin.servers.users);
  Object.assign(service.bot!, {
    listSubscriberRoles: async () => ({
      can_manage_roles: true,
      roles: [
        { id: subscriberRole, name: 'Synthetic paid crew', manageable: true },
        { id: communityRole, name: 'Synthetic community access', manageable: true },
        { id: '666666666666666666', name: 'Synthetic administrator', manageable: false },
      ],
    }),
    memberTagState: async (id: string) => ({ id, username: 'crew_owner', roles: [...roles] }),
    removeSubscriberRole: async (
      id: string,
      role: string,
      allowed: string[],
      guard: () => void,
    ) => {
      guard();
      expect(id).toBe(paidOwner);
      expect(allowed).toEqual([subscriberRole]);
      expect(role).toBe(subscriberRole);
      removals.push({ id, role });
      roles = roles.filter((value) => value !== role);
    },
  });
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
    sync_enabled: true,
    automation_enabled: false,
    price_tiers: [{ price_id: 'price_Crew', tier_id: 'sloop' }],
  });
  await stripe.linkCustomer({
    customer_id: 'cus_Crew0',
    discord_user_id: paidOwner,
    expected_revision: stripe.status().revision,
  });
  await page.goto('/#/settings/stripe');
  await expect(page.getByText('Live restricted key saved', { exact: true })).toBeVisible();
  await page.getByText('Stripe connection', { exact: true }).click();
  await expect(
    page.getByRole('checkbox', {
      name: 'Use verified Stripe billing for membership automation',
      exact: true,
    }),
  ).not.toBeChecked();
  await page.getByText('Subscriber role cleanup', { exact: true }).click();
  await expect(page.getByText(/^Keep MEE6 role assignment enabled/)).toBeVisible();
  const selected = page.getByRole('checkbox', { name: 'Synthetic paid crew', exact: true });
  await selected.check();
  await expect(page.getByRole('checkbox', { name: /Synthetic administrator/ })).toBeDisabled();
  await page.getByText('Remove expired subscriber roles automatically', { exact: true }).click();
  await expect(
    page.getByRole('checkbox', {
      name: 'Remove expired subscriber roles automatically',
      exact: true,
    }),
  ).toBeChecked();
  await expectContainedLayout(page);
  await page.screenshot({
    path: info.outputPath('subscriber-role-cleanup-policy.png'),
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Save role cleanup', exact: true }).click();
  await expect(
    page.getByText('Subscriber role cleanup settings saved.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Verified subscriber role cleanup', { exact: true })).toBeVisible();
  expect(stripe.status()).toMatchObject({
    automation_enabled: false,
    role_cleanup: { enabled: true, role_ids: [subscriberRole] },
  });
  await page.getByRole('button', { name: 'Test & sync Stripe', exact: true }).click();
  await expect.poll(() => removals).toEqual([{ id: paidOwner, role: subscriberRole }]);
  await expect(page.getByText('1 role removed', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Subscriber roles removed', exact: true }),
  ).toBeVisible();
  await expectContainedLayout(page);
  await page.screenshot({
    path: info.outputPath('subscriber-role-cleanup-result.png'),
    fullPage: true,
  });
  expect(roles).toEqual([communityRole]);
  expect(stripe.status()).toMatchObject({
    automation_enabled: false,
    role_cleanup: { enabled: true, removed_roles: 1, failed_members: 0 },
  });
  expect(admin.servers.users).toEqual(beforeAccounts);
  expect(admin.writes).toEqual([]);
  expect(admin.stateWrites).toEqual([]);
  expect(admin.createdCredentials).toEqual([]);
  expect(store.jobs()).toEqual([]);
  expect(store.membershipRecords()).toEqual([]);
  expect(mutations).toEqual(['POST /api/stripe/config', 'POST /api/stripe/sync']);
});

test('a paused subscription can be linked manually, unlinked and disconnected without adopting media accounts', async ({
  page,
  admin,
  mutations,
}, info) => {
  const store = admin.app.jellyport.store;
  admin.servers.users.emby.push({
    Id: 'e-crew',
    Name: 'crew_owner',
    Policy: { IsDisabled: false, IsAdministrator: false },
  });
  const roleId = '444444444444444444';
  const roleWrites: { id: string; add: string[]; remove: string[] }[] = [];
  Object.assign(admin.app.jellyport.service.bot!, {
    listTagRoles: async () => ({
      roles: [{ id: roleId, name: 'Emby Member', manageable: true }],
      can_manage_roles: true,
    }),
    memberTagState: async (id: string) => ({
      id,
      username: id === paidOwner ? 'crew_owner' : 'family_guest',
      roles: [],
    }),
    updateTagRoles: async (id: string, add: string[], remove: string[]) => {
      roleWrites.push({ id, add, remove });
    },
  });
  store.saveSettings({
    ...store.settings(),
    discord_guild_id: '333333333333333333',
    discord_enabled: true,
    discord_emby_role_id: roleId,
  });
  await page.goto('/#/settings/stripe');
  await expect(
    page.getByRole('heading', { name: 'Stripe subscriptions', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Billing review only', { exact: true })).toBeVisible();
  const key = page.getByLabel('Restricted Stripe API key', { exact: false });
  await key.fill('rk_test_' + crypto.randomUUID().replaceAll('-', ''));
  await page.getByRole('button', { name: 'Save Stripe settings', exact: true }).click();
  await expect(key).toHaveValue('');
  await expect(page.getByText('Test restricted key saved', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Test & sync Stripe', exact: true }).click();
  await expect(page.getByText('24 subscriptions', { exact: true })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Review links' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Needs a member' })).toBeVisible();
  const link = page.getByRole('button', { name: 'Link Synthetic crew owner', exact: true });
  await expect(link).toBeVisible();
  await expect(page.getByRole('button', { name: /^Link Synthetic / })).toHaveCount(24);
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('stripe-review.png'), fullPage: true });
  await link.click();
  const review = page.getByRole('dialog', { name: 'Link Synthetic crew owner', exact: true });
  const save = review.getByRole('button', { name: 'Save link' });
  await expect(save).toBeDisabled();
  await review.getByRole('searchbox', { name: 'Discord member' }).fill('crew_owner');
  await review.getByRole('button', { name: 'Select @crew_owner', exact: true }).click();
  await expect(review.getByRole('checkbox')).toHaveCount(0);
  await expect(save).toBeInViewport();
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('stripe-identity-dialog.png') });
  await save.click();
  await expect(review).toHaveCount(0);
  await expect(link).toHaveCount(0);
  expect(admin.app.jellyport.stripe.subscriptions()[0]).toMatchObject({
    pause_collection: true,
    linked_discord_id: paidOwner,
    linked_discord_username: 'crew_owner',
  });
  await page.getByText('Linked customers (1)', { exact: true }).click();
  const unlink = page.getByRole('button', { name: 'Unlink Synthetic crew owner', exact: true });
  await expect(page.getByRole('listitem').filter({ has: unlink })).toContainText('@crew_owner');
  await unlink.click();
  const remove = page.getByRole('dialog', { name: 'Unlink Synthetic crew owner', exact: true });
  await remove.getByRole('button', { name: 'Remove link' }).click();
  await expect(link).toBeVisible();
  expect(admin.app.jellyport.stripe.subscriptions()[0]!.linked_discord_id).toBeNull();
  expect(admin.writes).toEqual([]);
  expect(admin.stateWrites).toEqual([]);
  expect(admin.createdCredentials).toEqual([]);
  expect(store.jobs()).toEqual([]);
  expect(store.membershipRecords()).toEqual([]);
  expect(roleWrites).toEqual([]);
  expect(admin.app.jellyport.service.mediaOwnerships.list(store.settings())).toEqual([]);
  expect(mutations).toEqual([
    'POST /api/stripe/config',
    'POST /api/stripe/sync',
    'POST /api/stripe/links',
    'DELETE /api/stripe/links/cus_Crew0',
  ]);
  await page.getByText('Stripe connection', { exact: true }).click();
  await page.getByRole('button', { name: 'Disconnect Stripe…', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Disconnect Stripe?', exact: true });
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('stripe-disconnect.png'), fullPage: true });
  await confirm
    .getByRole('button', { name: 'Disconnect and clear billing data', exact: true })
    .click();
  await expect(page.getByText('Not connected', { exact: true })).toBeVisible();
  expect(admin.app.jellyport.stripe.subscriptions()).toEqual([]);
  expect(admin.writes).toEqual([]);
});

test('91 subscriptions link 59 verified Discord IDs automatically, 20 names in one action and leave 12 for manual linking', async ({
  page,
  admin,
  mutations,
}) => {
  const { store, service, stripe } = admin.app.jellyport;
  const guild = '333333333333333333';
  const sloop = '444444444444444444';
  const roster = Array.from({ length: 91 }, (_, i) => ({
    id: String(800_000_000_000_000_000n + BigInt(i)),
    username: 'sailor' + i,
    roles: [sloop],
  }));
  Object.assign(service.bot!, { roleRoster: async () => structuredClone(roster) });
  store.saveSettings({
    ...store.settings(),
    discord_enabled: true,
    discord_guild_id: guild,
    new_subscriber_source: 'mee6_roles',
    onboarding_roles: {
      guild_id: guild,
      verified_role_id: '555555555555555555',
      tos_role_id: '666666666666666666',
      tiers: [{ tier_id: 'sloop', role_id: sloop }],
    },
  });
  const subscriptions = roster.map(({ id, username }, i) => ({
    object: 'subscription',
    id: 'sub_' + i,
    livemode: false,
    status: 'active',
    collection_method: 'charge_automatically',
    cancel_at_period_end: false,
    metadata: i < 59 ? { discord_user_id: id } : {},
    customer: {
      object: 'customer',
      id: 'cus_' + i,
      livemode: false,
      name: 'Customer ' + i,
      email: (i >= 59 && i < 79 ? username : 'payer' + i) + '@example.test',
    },
    items: {
      has_more: false,
      data: [
        {
          id: 'si_' + i,
          quantity: 1,
          current_period_end: Math.floor(Date.now() / 1000) + 86400,
          price: { id: 'price_Crew', product: 'prod_Crew' },
        },
      ],
    },
  }));
  admin.setStripeHttpTransport(async (address, init) => {
    expect(init.method).toBe('GET');
    const path = new URL(address).pathname;
    const data =
      path === '/v1/subscriptions'
        ? subscriptions
        : path === '/v1/products'
          ? [{ id: 'prod_Crew', object: 'product', active: true, livemode: false, name: 'Sloop' }]
          : [];
    return Response.json({ object: 'list', has_more: false, data });
  });
  await page.goto('/#/settings/stripe');
  await page
    .getByLabel('Restricted Stripe API key')
    .fill('rk_test_' + crypto.randomUUID().replaceAll('-', ''));
  await page.getByRole('button', { name: 'Save Stripe settings' }).click();
  await expect(page.getByText('Test restricted key saved', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Test & sync Stripe' }).click();
  await expect(page.getByText('91 subscriptions', { exact: true })).toBeVisible();
  await expect(page.getByText('59 customers linked', { exact: true })).toBeVisible();
  const verify = (count: number) =>
    expect(stripe.subscriptions().map((s) => s.linked_discord_id)).toEqual(
      roster.map(({ id }, i) => (i < count ? id : null)),
    );
  verify(59);
  const bulk = page.getByRole('button', { name: 'Confirm 20 matches', exact: true });
  const manual = page.getByRole('button', { name: /^Link Customer / });
  await expect(manual).toHaveCount(12);
  await expect(page.getByRole('button', { name: /^Edit Customer / })).toHaveCount(20);
  await expect(page.getByText('@sailor59', { exact: true })).toBeVisible();
  await expectContainedLayout(page);
  await bulk.click();
  await expect(page.getByText('79 customers linked', { exact: true })).toBeVisible();
  await expect(bulk).toHaveCount(0);
  await expect(manual).toHaveCount(12);
  verify(79);
  await page.getByText('Linked customers (79)', { exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search linked customers' }).fill('sailor78');
  await expect(page.getByRole('button', { name: 'Unlink Customer 78' })).toBeVisible();
  await expectContainedLayout(page);
  expect(mutations).toEqual([
    'POST /api/stripe/config',
    'POST /api/stripe/sync',
    'POST /api/stripe/matches',
  ]);
  expect(store.jobs()).toEqual([]);
  expect(store.membershipRecords()).toEqual([]);
  expect(service.mediaOwnerships.list(store.settings())).toEqual([]);
  expect(admin.createdCredentials).toEqual([]);
  expect(admin.writes).toEqual([]);
  expect(admin.stateWrites).toEqual([]);
});

test('the migration plan links an Emby-only owner and records Discord-only access without provisioning', async ({
  page,
  admin,
  mutations,
}, info) => {
  admin.app.jellyport.store.saveSettings({
    ...admin.app.jellyport.store.settings(),
    discord_enabled: true,
    discord_guild_id: '999999999999999999',
  });
  const store = admin.app.jellyport.store;
  store.saveSettings({ ...store.settings(), discord_guild_id: '333333333333333333' });
  admin.servers.users.emby.push({
    Id: 'e-crew',
    Name: 'crew_owner',
    Policy: { IsDisabled: false, IsAdministrator: false },
  });
  const before = admin.servers.users.jellyfin.map((account) => account.Id);
  await page.goto('/#/memberships/overview');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Migrate users', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Edit migration for crew_owner', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit crew_owner', exact: true });
  await expect(edit).toContainText('@crew_owner');
  await expectContainedLayout(page);
  await page.screenshot({ path: info.outputPath('emby-only-review.png') });
  await edit.getByRole('button', { name: 'Link Emby only', exact: true }).click();
  await expect(edit).toHaveCount(0);
  expect(admin.app.jellyport.service.mappings.list(store.settings())).toEqual([]);
  expect(admin.app.jellyport.service.mediaOwnerships.list(store.settings())).toEqual([
    expect.objectContaining({ kind: 'emby', account_id: 'e-crew', discord_user_id: paidOwner }),
  ]);
  const discord = page.getByRole('button', { name: 'Discord members', exact: true });
  await discord.click();
  await page
    .getByRole('button', { name: 'Access exception for family_guest', exact: true })
    .click();
  const review = page.getByRole('dialog');
  await review
    .getByRole('combobox', { name: 'Gap review exception', exact: true })
    .selectOption('non_media');
  await review
    .getByLabel('Private approval note', { exact: true })
    .fill('Approved community-only Discord access.');
  await expectContainedLayout(page);
  await review.getByRole('button', { name: 'Save exception', exact: true }).click();
  await expect(review).toHaveCount(0);
  const approved = page.getByText(
    'Approved Discord access without media · Approved community-only Discord access.',
    { exact: true },
  );
  await expect(approved).toBeVisible();
  await expectContainedLayout(page);
  await page.screenshot({
    path: info.outputPath('approved-discord-only-access.png'),
    fullPage: true,
  });
  await page.reload();
  await discord.click();
  await expect(approved).toBeVisible();
  expect(admin.createdCredentials).toEqual([]);
  expect(admin.servers.users.jellyfin.map((account) => account.Id)).toEqual(before);
  expect(admin.writes).toEqual([]);
  expect(admin.stateWrites).toEqual([]);
  expect(store.jobs()).toEqual([]);
  expect(store.membershipRecords()).toEqual([]);
  expect(mutations.filter((path) => path !== 'POST /api/identity-review/refresh')).toEqual([
    'POST /api/identity-review/apply',
    'POST /api/identity-review/apply',
  ]);
});
