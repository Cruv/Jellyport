import { test, expect, paidOwner } from './media-admin-fixtures';

for (const existing of [false, true])
  test(`paid roles welcome ${existing ? 'an approved Emby owner' : 'a new subscriber'} with no administrator action`, async ({
    admin,
    page,
    mutations,
  }) => {
    const { service, store } = admin.app.jellyport;
    const guild = '900000000000000001';
    const tier = '900000000000000002';
    const verified = '900000000000000003';
    const tos = '900000000000000004';
    const roles = [tier];
    store.saveSettings({
      ...store.settings(),
      discord_enabled: true,
      discord_guild_id: guild,
      auto_provision: true,
      auto_create_new_subscribers: true,
      new_subscriber_source: 'mee6_roles',
      onboarding_roles: {
        guild_id: guild,
        verified_role_id: verified,
        tos_role_id: tos,
        tiers: [{ tier_id: 'sloop', role_id: tier }],
      },
    });
    if (existing)
      service.mediaOwnerships.save(
        [
          {
            kind: 'emby',
            server_id: 'demo-emby',
            account_id: 'e-alex',
            username: 'alex',
            discord_user_id: paidOwner,
            slot: 1,
          },
        ],
        store.settings(),
      );
    const bot = service.bot!;
    bot.onboardingMember = async (id) => ({ id, username: 'crew_owner', roles });
    let authenticated = 0;
    bot.sendCredentials = async (id, username, password, _url, _active, _message, delivery) => {
      delivery!.guard();
      // This synthetic media server records the credentials it accepted on creation.
      const account = admin.servers.users.jellyfin.find((u) => u.Name === username);
      if (
        id === paidOwner &&
        account &&
        !account.Policy?.IsDisabled &&
        password &&
        admin.createdCredentials.some((c) => c.username === username && c.password === password)
      )
        authenticated++;
    };
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
    mutations.length = 0;
    await service.onboardingRoleChange(paidOwner, [], [tier], guild);
    await Promise.all([...service.jobTasks.values()]);
    expect(store.jobCount()).toBe(0);
    roles.push(verified, tos);
    await service.onboardingRoleChange(paidOwner, [tier], roles, guild);
    await Promise.all([...service.jobTasks.values()]);
    expect(store.jobCount()).toBe(1);
    expect(store.subscriptions()[0]?.status).toBe('applied');
    expect(authenticated).toBe(1);
    const user = admin.servers.users.jellyfin.find(
      (u) => u.Name === (existing ? 'alex' : 'crew_owner'),
    )!;
    expect(user).toBeDefined();
    if (existing) expect(admin.servers.played[user.Id]).toEqual(new Set(['1', '2', '3']));
    expect(store.takeCredentials(store.jobs()[0]!.id)).toHaveLength(0);
    expect(mutations).toEqual([]);
    console.log(`ADMIN ACTIONS paid roles ${existing ? 'approved owner' : 'new subscriber'}: 0`);
  });
