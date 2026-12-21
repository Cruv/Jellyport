import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { startCommunity, type Community } from './fixtures/community.js';

let fixture: Community;
afterEach(async () => {
  try {
    await fixture?.close();
  } finally {
    vi.useRealTimers();
  }
});
const waitFor = (check: () => void | Promise<void>, timeout = 7000) =>
  vi.waitFor(check, { timeout, interval: 100 });

async function install() {
  const f = (fixture = await startCommunity());
  const { admin, gateway, jellyfinUrl } = f;
  const { ids } = gateway;
  let cookie = '',
    csrf = '';
  async function request(
    path: string,
    value?: unknown,
    method = value === undefined ? 'GET' : 'POST',
  ) {
    const response = await fetch(f.url + path, {
      method,
      headers: {
        cookie,
        origin: f.url,
        'X-CSRF-Token': csrf,
        ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: JSON.stringify(value),
    });
    cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? cookie;
    const data = await response.json();
    if (!response.ok) throw Error(path + ' returned ' + response.status + ' ' + data.detail);
    csrf = data.csrf_token ?? data.session?.csrf_token ?? csrf;
    return data;
  }
  await request('/api/session');
  await request('/api/setup/connect', { jellyfin_url: jellyfinUrl, api_key: admin.apiKey });
  await request('/api/setup/complete', {
    template_user_id: 'template',
    jellyfin_public_url: 'https://watch.example.test',
  });
  await request('/api/login', { username: admin.username, password: admin.password });
  async function save(changes: Record<string, unknown>) {
    const settings = await request('/api/settings');
    await request(
      '/api/settings',
      {
        changes,
        expected_revisions: Object.fromEntries(
          Object.keys(changes).map((key) => [key, settings.field_revisions[key] ?? '0']),
        ),
      },
      'PUT',
    );
  }
  async function enable() {
    const options = await request('/api/discord/setup', {
      token: gateway.token,
      guild_id: ids.guild,
    });
    expect(options.roles.map((role: { name: string }) => role.name)).toEqual(
      expect.arrayContaining([
        'Verified Crewmember',
        'Blackbeard ToS',
        'Galleon',
        'Brigantine',
        'Sloop',
      ]),
    );
    await save({
      emby_url: 'http://emby.example.test',
      emby_api_key: randomUUID(),
      discord_enabled: true,
      discord_guild_id: ids.guild,
      discord_bot_token: gateway.token,
      discord_admin_role_id: ids.admin,
      discord_application_id: ids.bot,
    });
    await waitFor(() => expect(f.app.jellyport.bot.status().connected).toBe(true));
    await save({
      new_subscriber_source: 'mee6_roles',
      auto_create_new_subscribers: true,
      auto_provision: true,
      auto_disable: true,
      onboarding_roles: {
        guild_id: ids.guild,
        verified_role_id: ids.verified,
        tos_role_id: ids.tos,
        tiers: [
          { tier_id: 'sloop', role_id: ids.sloop },
          { tier_id: 'brigantine', role_id: ids.brigantine },
          { tier_id: 'galleon', role_id: ids.galleon },
        ],
      },
    });
    await waitFor(() => expect(f.app.jellyport.bot.status().connected).toBe(true));
    // Let baseline reconciliation read the pre-existing state before sending
    // the first update. If it never scans, still run the rest of the journey.
    for (let i = 0; !gateway.traffic.lists && i < 40; i++) await pause(50);
    expect.soft(gateway.traffic.lists).toBeGreaterThan(0);
  }
  return { ...f, request, enable, ids, positive: [ids.verified, ids.tos, ids.sloop] };
}
it('F-1 completes private sign-in for uncached members in any role order and ignores duplicates', async () => {
  const { gateway, enable, signIn, ids, positive, creates } = await install();
  const people = positive.map((missing, index) =>
    gateway.join(
      'uncached' + index,
      positive.filter((id) => id !== missing),
      { silent: true },
    ),
  );
  await enable();
  for (const person of people) {
    gateway.update(person, positive);
    gateway.update(person, positive);
  }
  await waitFor(() => expect(gateway.messages.length).toBe(3));
  const reads = gateway.traffic.lists;
  for (const [index, person] of people.entries()) {
    const message = gateway.messages.find((m) => m.recipient === person)!;
    expect(await signIn(message)).toBe('uncached' + index);
    gateway.update(person, [ids.sloop, ids.tos, ids.verified]);
  }
  await waitFor(() => expect(gateway.traffic.lists).toBeGreaterThan(reads));
  expect(gateway.messages.length).toBe(3);
  expect(creates.sort()).toEqual(['uncached0', 'uncached1', 'uncached2']);
});
it('F-3 disables the household after losing the paid role', async () => {
  const { gateway, enable, signIn, ids, media } = await install();
  await enable();
  const person = gateway.join('fresh', []);
  gateway.update(person, [ids.verified, ids.tos, ids.galleon]);
  await waitFor(() => expect(gateway.messages.length).toBe(3));
  expect(await Promise.all(gateway.messages.map(signIn))).toEqual(['fresh', 'fresh_2', 'fresh_3']);
  gateway.update(person, [ids.verified, ids.tos]);
  await waitFor(() =>
    expect(
      media.users.jellyfin
        .filter((u) => u.Name.startsWith('fresh'))
        .map((u) => u.Policy?.IsDisabled),
    ).toEqual([true, true, true]),
  );
  expect(await Promise.all(gateway.messages.map(signIn))).toEqual([null, null, null]);
});

it('F-2 bulk migration, disable and enable honor all six accounts of a Galleon household', async () => {
  const { gateway, enable, request, ids, media, signIn } = await install();
  const owner = gateway.join('crew004', [ids.galleon, ids.verified, ids.tos], { silent: true });
  const names = ['crew004', 'crew004_2', 'crew004_3'];
  for (const Name of names) {
    media.users.emby.push({
      Id: 'e-' + Name,
      Name,
      Policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true },
    });
    media.played['e-' + Name] = new Set(['1', '2']);
  }
  await enable();
  const path = '/api/migrations/plan';
  const plan = await request(path);
  const reply = await request(path, { action: 'bulk', revision: plan.revision });
  await waitFor(async () =>
    expect((await request('/api/jobs/' + reply.jobs[0])).status).toBe('completed'),
  );
  expect((await Promise.all(gateway.messages.map(signIn))).sort()).toEqual(names);
  const status = () =>
    [...media.users.emby, ...media.users.jellyfin]
      .filter((row) => names.includes(row.Name))
      .map((row) => row.Policy?.IsDisabled);
  const access = async (disabled: boolean) => {
    const review = await request('/api/accounts/access/review', {
      kind: 'emby',
      user_id: 'e-crew004',
      expected_username: 'crew004',
      disabled,
      expected_profile_revision: '',
      expected_discord_user_id: owner,
    });
    await request('/api/accounts/access/accept', { review_token: review.review_token });
    return review.account_limit;
  };
  await access(true);
  expect(status()).toEqual(Array(6).fill(true));
  const allowance = await access(false);
  expect({ allowance, disabled: status() }).toEqual({
    allowance: 3,
    disabled: Array(6).fill(false),
  });
  expect((await request('/api/memberships')).memberships).toContainEqual(
    expect.objectContaining({
      discord_user_id: owner,
      tier_id: 'galleon',
      account_limit: 3,
    }),
  );
});
it('F-11 identifies a member with conflicting paid roles without creating or sending', async () => {
  const { gateway, enable, request, ids, positive, creates } = await install();
  await enable();
  const owner = gateway.join('tierclash', []);
  gateway.update(owner, [...positive, ids.galleon]);
  await waitFor(async () =>
    expect((await request('/api/subscriptions')).events).toContainEqual(
      expect.objectContaining({
        source: 'mee6_roles',
        username: 'tierclash',
        discord_user_id: owner,
        error: expect.stringMatching(/Sloop.*Galleon|Galleon.*Sloop/i),
      }),
    ),
  );
  expect(creates).toEqual([]);
  expect(gateway.messages.length).toBe(0);
});
it('F-1 reconciles a paid role granted during a gateway outage on reconnect', async () => {
  const { gateway, enable, signIn, ids, positive } = await install();
  const owner = gateway.join('offline', [ids.verified, ids.tos], { silent: true });
  await enable();
  const seen = gateway.traffic.connections;
  gateway.disconnect();
  gateway.update(owner, positive, true);
  await waitFor(() => expect(gateway.traffic.connections).toBeGreaterThan(seen), 24000);
  await waitFor(() => expect(gateway.messages.length).toBe(1));
  expect(await signIn(gateway.messages[0]!)).toBe('offline');
}, 35000);
it('F-1 holds already-qualified members for one approval, including after repeated updates', async () => {
  const { gateway, enable, signIn, request, positive, creates } = await install();
  const names = ['existing1', 'existing2'];
  const owners = names.map((name) => gateway.join(name, positive, { silent: true }));
  await enable();
  const path = '/api/discord/role-review';
  await waitFor(async () => expect((await request(path)).welcome.members.length).toBe(2));
  for (const owner of owners) gateway.update(owner, positive);
  const { welcome } = await request(path);
  expect(creates).toEqual([]);
  expect(welcome.members.map((m: { username: string }) => m.username).sort()).toEqual(names);
  await request(path, { action: 'welcome', revision: welcome.revision });
  await waitFor(() => expect(gateway.messages.length).toBe(2));
  expect((await Promise.all(gateway.messages.map(signIn))).sort()).toEqual(names);
  expect(creates.sort()).toEqual(names);
});
it('F-3 a failed or incomplete roster cannot disable a member', async () => {
  const { gateway, enable, signIn, ids, positive, request } = await install();
  await enable();
  const id = gateway.join('stays', []);
  gateway.update(id, positive);
  await waitFor(() => expect(gateway.messages.length).toBe(1));
  const message = gateway.messages[0]!;
  for (const fault of ['failedRoster', 'incompleteRoster'] as const) {
    const reads = gateway.traffic.lists;
    gateway.faults[fault] = true;
    gateway.update(id, [ids.verified, ids.tos]);
    await waitFor(() => expect(gateway.traffic.lists).toBeGreaterThan(reads));
    await waitFor(async () =>
      expect((await request('/api/subscriptions')).events).toContainEqual(
        expect.objectContaining({
          username: 'stays',
          status: 'failed',
          error: expect.stringMatching(/refresh|verify/i),
        }),
      ),
    );
    expect(await signIn(message)).toBe('stays');
    gateway.faults[fault] = false;
  }
  gateway.update(id, [ids.verified, ids.tos]);
  await waitFor(async () => expect(await signIn(message)).toBeNull());
});

it('F-3 holds a mass loss for one exact approval and rejects a stale decision', async () => {
  const { gateway, enable, signIn, request, positive } = await install();
  const names = ['member1', 'member2', 'member3'];
  await enable();
  const owners = names.map((name) => gateway.join(name, []));
  for (const owner of owners) gateway.update(owner, positive);
  await waitFor(() => expect(gateway.messages.length).toBe(3));
  const members = async () =>
    (await Promise.all(gateway.messages.map(signIn))).filter(Boolean).sort();
  const path = '/api/discord/role-review';
  expect(await members()).toEqual(names);
  for (const owner of owners) gateway.update(owner, []);
  await waitFor(async () => expect((await request(path)).disable.members.length).toBe(3));
  const { disable } = await request(path);
  expect(await members()).toEqual(names);
  gateway.update(owners[0]!, positive, true);
  await expect(request(path, { action: 'disable', revision: disable.revision })).rejects.toThrow(
    /changed|refresh/i,
  );
  expect(await members()).toEqual(names);
  await waitFor(async () => expect((await request(path)).disable.members.length).toBe(2));
  const current = await request(path);
  await request(path, { action: 'disable', revision: current.disable.revision });
  await waitFor(async () => expect(await members()).toEqual(['member1']));
  expect((await request(path)).disable.members).toEqual([]);
});

it('F-11 an unowned Emby match and an unreadable recipient are named, never messaged', async () => {
  const { gateway, enable, request, positive, creates } = await install();
  await enable();
  const collision = gateway.join('alex', []);
  const unreadable = gateway.join('unverified', []);
  gateway.faults.unverifiable.add(unreadable);
  gateway.update(collision, positive);
  gateway.update(unreadable, positive);
  await waitFor(async () => {
    const { events } = await request('/api/subscriptions');
    for (const username of ['alex', 'unverified'])
      expect(events).toContainEqual(
        expect.objectContaining({
          username,
          error: expect.stringMatching(/verify|approve|review|refresh/i),
        }),
      );
  });
  expect(creates).toEqual([]);
  expect(gateway.messages.length).toBe(0);
});

it('F-1 a missed gateway update is picked up by the periodic member scan', async () => {
  // Advance the maintenance interval only. Discord handshakes, request
  // deadlines, retries, sessions and account writes still run in real time.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { gateway, enable, signIn, ids, positive } = await install();
  const owner = gateway.join('silent', [ids.verified, ids.tos], { silent: true });
  await enable();
  gateway.update(owner, positive, true);
  const lists = gateway.traffic.lists;
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await waitFor(() => expect(gateway.traffic.lists).toBeGreaterThan(lists));
  await waitFor(() => expect(gateway.messages.length).toBe(1));
  expect(await signIn(gateway.messages[0]!)).toBe('silent');
});

it('F-3 preserves Family access and the attribution of an outside manual disable on expiry', async () => {
  const { gateway, enable, media, request, ids, signIn } = await install();
  await enable();
  const owner = gateway.join('mixed', []);
  gateway.update(owner, [ids.galleon, ids.verified, ids.tos]);
  await waitFor(() => expect(gateway.messages.length).toBe(3));
  const family = media.users.jellyfin.find((u) => u.Name === 'mixed_2')!;
  const manual = media.users.jellyfin.find((u) => u.Name === 'mixed_3')!;
  await request('/api/account-profiles', {
    kind: 'jellyfin',
    user_id: family.Id,
    family: true,
    owner_name: '',
    notes: '',
    expected_revision: '',
  });
  // A server administrator, outside Jellyport, has already disabled account 3.
  manual.Policy!.IsDisabled = true;
  gateway.update(owner, [ids.galleon, ids.verified]);
  await waitFor(async () =>
    expect((await request('/api/subscriptions')).events).toContainEqual(
      expect.objectContaining({ action: 'expire', status: 'applied', discord_user_id: owner }),
    ),
  );
  expect(await Promise.all(gateway.messages.map(signIn))).toEqual([null, 'mixed_2', null]);
  const { memberships } = await request('/api/memberships');
  expect(
    memberships[0].links.map(
      (link: { disabled_by_jellyport: number }) => link.disabled_by_jellyport,
    ),
  ).toEqual([1, 0, 0]);
});

it('F-3 leaves an approved Discord access exception in place on paid role loss', async () => {
  const { gateway, enable, signIn, request, positive } = await install();
  await enable();
  const owner = gateway.join('exceptional', []);
  gateway.update(owner, positive);
  await waitFor(() => expect(gateway.messages.length).toBe(1));
  const { revision, rows } = await request('/api/identity-review');
  const person = rows.find((row: { member?: { id: string } }) => row.member?.id === owner);
  await request('/api/identity-review/apply', {
    revision,
    selections: [
      {
        row_id: person.id,
        discord_user_id: owner,
        stripe_customer_ids: [],
        accounts: [],
        exception: { kind: 'approved', note: 'Approved personal exception' },
      },
    ],
  });
  gateway.update(owner, [], true);
  await request('/api/discord/role-review', { action: 'refresh', revision: '' });
  expect(await signIn(gateway.messages[0]!)).toBe('exceptional');
});

it('F-8 keeps verified history synced when Discord refuses a message and retries delivery only once', async () => {
  const { gateway, enable, request, ids, media, signIn } = await install();
  const owner = gateway.join('refused1', [ids.sloop, ids.verified, ids.tos], { silent: true });
  gateway.refused.add(owner);
  for (const Name of ['refused1', 'sent1']) {
    if (Name === 'sent1') gateway.join(Name, [ids.sloop, ids.verified, ids.tos], { silent: true });
    media.users.emby.push({
      Id: 'e-' + Name,
      Name,
      Policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true },
    });
    media.played['e-' + Name] = new Set(['1', '2']);
  }
  await enable();
  const path = '/api/migrations/plan';
  const plan = await request(path);
  const reply = await request(path, { action: 'bulk', revision: plan.revision });
  const url = '/api/jobs/' + reply.jobs[0];
  await waitFor(async () => expect((await request(url)).status).toMatch(/completed|partial/));
  const job = await request(url);
  const row = job.results.find((r: { username: string }) => r.username === 'refused1');
  expect(row).toMatchObject({
    can_resend: true,
    discord_delivery: 'failed',
    migration_outcome: { execution: 'verified' },
  });
  expect(
    (await request(path)).rows.find(
      (r: { source_username: string }) => r.source_username === 'refused1',
    ),
  ).toMatchObject({ decision: 'accepted' });
  expect((await request(url + '/summary')).outcome_status).toBe('completed');
  expect(gateway.messages).toHaveLength(2);
  gateway.refused.clear();
  const resend = () => request(url + '/resend', { username: row.username });
  expect(
    (await Promise.allSettled([resend(), resend()])).filter((r) => r.status === 'fulfilled'),
  ).toHaveLength(1);
  expect(gateway.messages).toHaveLength(3);
  expect(await signIn(gateway.messages.at(-1)!)).toBe('refused1');
  expect(fixture.app.jellyport.store.credentialDeliveryIssues(6)).toHaveLength(0);
  expect((await request(url)).credential_availability.available).toBe(0);
  await expect(resend()).rejects.toThrow();
  expect(media.users.jellyfin.filter((u) => u.Name === row.username)).toHaveLength(1);
  expect(gateway.messages).toHaveLength(3);
});

it.each(['lost', 'claimed', 'changed', 'expired'] as const)(
  'F-8 withholds a resend after a %s delivery or account',
  async (fault) => {
    const { gateway, enable, request, ids, media } = await install();
    const Name = 'noresend';
    const owner = gateway.join(Name, [ids.sloop, ids.verified, ids.tos], { silent: true });
    if (fault === 'lost') gateway.faults.dropMessageResponse = true;
    else gateway.refused.add(owner);
    media.users.emby.push({
      Id: 'noresend-id',
      Name,
      Policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true },
    });
    media.played['noresend-id'] = new Set(['1', '2']);
    await enable();
    const path = '/api/migrations/plan',
      plan = await request(path);
    const reply = await request(path, { action: 'bulk', revision: plan.revision });
    const url = '/api/jobs/' + reply.jobs[0];
    await waitFor(async () => expect((await request(url)).status).toMatch(/completed|partial/));
    expect(gateway.messages).toHaveLength(1);
    gateway.refused.clear();
    if (fault === 'claimed') await request(url + '/credentials', { recoverable: true });
    if (fault === 'changed')
      media.users.jellyfin.find((u) => u.Name === Name)!.Name = 'replacement';
    if (fault === 'expired') gateway.update(owner, [ids.verified, ids.tos]);
    await expect(request(url + '/resend', { username: Name })).rejects.toThrow();
    expect(gateway.messages).toHaveLength(1);
  },
);
