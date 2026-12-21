import { discordAuthority } from '../server/discord-authority';
import { test as base, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type JellyportApp } from '../server/main';
import {
  test,
  expect,
  navigate,
  paidOwner,
  guestOwner,
  type AdminFixture,
} from './media-admin-fixtures';

// Count deliberate inputs on the rendered page, including those in shared helpers.
// One fill is one action regardless of length. Never record a field value.
async function startCount(page: Page, origin: string) {
  await page.goto(origin + '/#/overview');
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  const counter = await page.evaluateHandle(() => {
    const actions: string[] = [];
    document.addEventListener(
      'click',
      (event) => {
        const element = event.target as Element;
        if (element.closest('button, a, summary')) actions.push('click');
        else if (element.matches('input[type=checkbox], input[type=radio]')) actions.push('toggle');
      },
      true,
    );
    document.addEventListener(
      'change',
      (event) => {
        if (event.target instanceof HTMLSelectElement) actions.push('select');
      },
      true,
    );
    let lastField: Element | null = null;
    document.addEventListener(
      'focusout',
      () => {
        lastField = null;
      },
      true,
    );
    document.addEventListener(
      'input',
      (event) => {
        const input = event.target as Element;
        if (
          input.matches('textarea, input:not([type=checkbox]):not([type=radio])') &&
          lastField !== input
        ) {
          actions.push('fill');
          lastField = input;
        }
      },
      true,
    );
    return actions;
  });
  return async (scenario: string, desktopLimit: number) => {
    const actions = await counter.jsonValue();
    const limit = desktopLimit + Number(test.info().project.name !== 'desktop');
    console.log(`${scenario}: ${actions.length} administrator actions (${actions.join(', ')})`);
    await test.info().attach('Administrator actions', {
      body: JSON.stringify({ scenario, total: actions.length, actions }),
      contentType: 'application/json',
    });
    expect(actions).toContain('click');
    expect(actions.length).toBeLessThanOrEqual(limit);
  };
}

async function prepare(admin: AdminFixture) {
  const { service, store, stripe } = admin.app.jellyport;
  store.saveSettings({
    ...store.settings(),
    discord_enabled: true,
    discord_guild_id: '333333333333333333',
    discord_member_role_id: '555555555555555555',
    new_subscriber_source: 'trusted_messages',
  });
  for (const source of admin.servers.users.emby)
    source.Policy = { IsAdministrator: false, IsDisabled: false };
  const authority = discordAuthority(store.settings());
  service.bot!.authority = () => authority;
  const bot = service.bot!;
  const members = [
    { id: paidOwner, username: 'crew_owner' },
    { id: guestOwner, username: 'new_member' },
  ];
  bot.recipientIdentity = async (id) => {
    const member = members.find((member) => member.id === id);
    if (!member) throw new Error('Unknown synthetic Discord member.');
    return member;
  };
  bot.searchMembers = async (query) => ({
    members: members
      .filter((member) => member.username.includes(query.toLowerCase()))
      .map((member) => ({
        ...member,
        membership_active: true,
        display_name: null,
        nickname: null,
      })),
    truncated: false,
  });
  const delivered: string[] = [];
  bot.sendCredentials = async (id, username, password, _url, requireMembership) => {
    if (
      requireMembership &&
      admin.createdCredentials.some(
        (entry) => entry.username === username && entry.password === password,
      )
    )
      delivered.push(`${id}:${username}`);
  };
  admin.activateStripeSubscription();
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
    price_tiers: [{ price_id: 'price_Crew', tier_id: 'brigantine' }],
  });
  await stripe.linkCustomer({
    customer_id: 'cus_Crew0',
    discord_user_id: paidOwner,
    expected_revision: stripe.status().revision,
  });
  return delivered;
}

// Give each extended demo scenario its own household state, even when all
// browser profiles run in sequence or other specs have used the shared demo.
const demo = base.extend<{ isolated: { app: JellyportApp; url: string } }>({
  isolated: async ({ page }, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'jellyport-action-demo-'));
    const inherited = Object.entries(process.env).filter(([name]) => name.startsWith('JELLYPORT_'));
    let app: JellyportApp | undefined;
    try {
      for (const [name] of inherited) delete process.env[name];
      app = await createApp({
        demo: true,
        dataDir: directory,
        allowedHosts: ['127.0.0.1'],
        secureCookie: false,
      });
      const url = await app.listen({ host: '127.0.0.1', port: 0 });
      expect(new URL(url).hostname).toBe('127.0.0.1');
      const failures: string[] = [];
      await page.context().route('**/*', async (route) => {
        if (new URL(route.request().url()).origin !== url) {
          failures.push('Unexpected external browser request.');
          await route.abort();
        } else await route.continue();
      });
      page.on('pageerror', (error) => failures.push(error.message));
      const session = await (await page.request.get(url + '/api/session')).json();
      expect(session.demo).toBe(true);
      const login = await page.request.post(url + '/api/login', {
        headers: { 'X-CSRF-Token': session.csrf_token },
        data: { username: 'admin', password: 'demo-jellyport' },
      });
      expect(login.ok()).toBe(true);
      await use({ app, url });
      expect(failures).toEqual([]);
    } finally {
      try {
        await app?.close();
      } finally {
        for (const [name, value] of inherited) process.env[name] = value;
        await rm(directory, { recursive: true, force: true });
      }
    }
  },
});

async function migrate(page: Page) {
  await navigate(page, 'Migrate users');
  await expect(page.getByRole('checkbox', { name: 'Use saved Emby snapshot' })).toHaveCount(0);
  for (const username of ['alex', 'sam'])
    await page.getByRole('checkbox', { name: 'Select ' + username, exact: true }).check();
  await page.getByRole('button', { name: 'Preview migration (2)' }).click();
  const review = page.getByRole('dialog', { name: 'Review your migration' });
  await review.getByRole('searchbox', { name: 'Discord owner', exact: true }).fill('crew_owner');
  await review.getByRole('button', { name: 'Select @crew_owner' }).click();
  await expect(review.getByRole('button', { name: /^Next:/ })).toHaveCount(0);
  await review.getByRole('button', { name: 'Start migration' }).click();
}

async function create(page: Page) {
  await navigate(page, 'Create account');
  await page.getByRole('searchbox', { name: 'Discord member (optional)' }).fill('new_member');
  await page.getByRole('button', { name: 'Select @new_member' }).click();
  await page.getByRole('main').getByRole('button', { name: 'Create account', exact: true }).click();
}

demo(
  'creates a custom Jellyfin username for the selected Discord member',
  async ({ page, isolated: { app, url } }) => {
    const report = await startCount(page, url);
    await navigate(page, 'Create account');
    await page.getByRole('searchbox', { name: 'Discord member (optional)' }).fill('new_member');
    await page.getByRole('button', { name: 'Select @new_member' }).click();
    const username = page.getByLabel('Username', { exact: true });
    await expect(username).toHaveValue('new_member');
    await username.fill('RiverGuest');
    await page
      .getByRole('main')
      .getByRole('button', { name: 'Create account', exact: true })
      .click();
    const { store } = app.jellyport;
    await expect
      .poll(() => store.jobs()[0]?.results[0]?.discord_delivery, { timeout: 15000 })
      .toBe('sent');
    expect(store.jobs()).toHaveLength(1);
    expect(store.botMessages(store.jobs()[0]!.id)).toMatchObject([
      { recipient_id: guestOwner, account_username: 'RiverGuest', status: 'sent' },
    ]);
    expect(store.linksForMember(guestOwner)).toMatchObject([{ username: 'RiverGuest' }]);
    await report('New subscriber with custom Jellyfin username', 5);
  },
);

for (const { name, owner, usernames, run, limit } of [
  {
    name: 'Existing household',
    owner: paidOwner,
    usernames: ['alex', 'sam'],
    run: migrate,
    limit: 7,
  },
  { name: 'New subscriber', owner: guestOwner, usernames: ['new_member'], run: create, limit: 4 },
]) {
  async function measure(page: Page, { app, url }: { app: JellyportApp; url: string }) {
    const { store, stripe } = app.jellyport;
    const report = await startCount(page, url);
    await run(page);
    await expect
      .poll(() => store.jobs()[0]?.results.map((r) => r.discord_delivery), { timeout: 15000 })
      .toEqual(usernames.map(() => 'sent'));
    const job = store.jobs()[0]!;
    expect(
      store
        .botMessages(job.id)
        .map((message) => [message.recipient_id, message.account_username, message.status])
        .sort(),
    ).toEqual(usernames.map((username) => [owner, username, 'sent']));
    expect(
      store
        .linksForMember(owner)
        .map((link) => link.username)
        .sort(),
    ).toEqual(usernames);
    if (owner === paidOwner) {
      expect(stripe.status().linked_customer_count).toBe(1);
      expect(job.results.map((r) => r.data?.verification?.mismatched)).toEqual([0, 0]);
      expect(job.results.map((r) => r.data?.verification?.verified).sort()).toEqual([1, 3]);
    }
    await report(name, limit);
  }

  test(`prelinked administrator actions · ${name}`, async ({ page, admin }) => {
    const delivered = await prepare(admin);
    await measure(page, admin);
    expect(delivered.sort()).toEqual(usernames.map((username) => `${owner}:${username}`));
    if (owner === paidOwner) {
      for (const link of admin.app.jellyport.store.linksForMember(owner))
        expect(admin.servers.played[link.remote_id]).toEqual(
          new Set(link.username === 'alex' ? ['1', '2', '3'] : ['3']),
        );
    }
  });

  demo(`extended demo administrator actions · ${name}`, async ({ page, isolated }) => {
    await measure(page, isolated);
  });
}
