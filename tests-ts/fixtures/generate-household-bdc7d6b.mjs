// Regenerate with node --import tsx tests-ts/fixtures/generate-household-bdc7d6b.mjs
// from a clone containing the audited commit. CI uses the exported SQL directly.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const revision = 'bdc7d6b6fb27af1f8aac82fe2529ac5c3482f649';
const owner = '111111111111111111';
const stamp = '2026-11-01T00:00:00.000Z';
const stripeKey = 'rk_test_' + randomBytes(16).toString('hex');
for (const name of Object.keys(process.env))
  if (name.startsWith('JELLYPORT_')) delete process.env[name];
mkdirSync('build', { recursive: true });
const scratch = mkdtempSync(join(process.cwd(), 'build', 'legacy-household-'));
try {
  const archive = execFileSync('git', ['archive', revision, 'server', 'package.json'], {
    maxBuffer: 16 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', scratch], { input: archive });
  const { Store } = await import(join(scratch, 'server/store.ts'));
  const { Service } = await import(join(scratch, 'server/service.ts'));
  const { DemoServers } = await import(join(scratch, 'server/demo.ts'));
  const { StripeIntegration } = await import(join(scratch, 'server/stripe-integration.ts'));
  const store = new Store(join(scratch, 'synthetic'));
  const servers = new DemoServers();
  const service = new Service(store, {
    clientFactory: (...args) => {
      const client = servers.factory(...args);
      const create = client.createUser.bind(client);
      client.createUser = async (...input) => {
        const created = await create(...input);
        servers.users.jellyfin.find((user) => user.Id === created.Id).Id = 'j-sam';
        return { ...created, Id: 'j-sam' };
      };
      return client;
    },
  });
  const settings = {
    ...store.settings(),
    emby_url: 'http://emby.example.invalid',
    emby_api_key: '$MEDIA_KEY',
    jellyfin_url: 'http://jellyfin.example.invalid',
    jellyfin_api_key: '$MEDIA_KEY',
    template_user_id: 'template',
    discord_guild_id: '333333333333333333',
    discord_member_role_id: '444444444444444444',
  };
  store.completeAuth(
    store.ensureAuthState().generation,
    {
      kind: 'configured',
      serverUrl: settings.jellyfin_url,
      serverId: 'demo-jellyfin',
      apiKeyName: 'fixture',
    },
    () => settings,
  );
  const role = service.roles.save(
    {
      name: 'Household preset',
      parameters: {
        policy: { IsAdministrator: false, EnableAllFolders: true, EnableMediaPlayback: true },
        configuration: { SubtitleMode: 'Smart' },
        display: null,
      },
    },
    settings,
  );
  settings.default_role_id = role.id;
  store.saveSettings(settings);
  service.profiles.save(
    {
      kind: 'emby',
      user_id: 'e-sam',
      family: true,
      owner_name: 'Crew',
      notes: 'Synthetic Family note',
    },
    settings,
  );
  const job = await service.migrateUsers(['e-sam']);
  await service.jobTasks.get(job.id);
  if (store.job(job.id).status !== 'completed' || !store.migrationSources(job.id))
    throw new Error('Expected a completed migration with a source binding.');
  service.memberships.save(
    { discord_user_id: owner, base_username: 'sam', tier_id: 'brigantine', account_limit: 2 },
    settings,
  );
  for (const [index, username] of ['sam', 'river'].entries()) {
    const slot = index + 1;
    store.saveLink(owner, username, 'j-' + username, slot === 2, slot);
    service.mediaOwnerships.save(
      ['emby', 'jellyfin'].map((kind) => ({
        kind,
        server_id: 'demo-' + kind,
        account_id: kind[0] + '-' + username,
        username,
        discord_user_id: owner,
        slot,
      })),
      settings,
    );
    service.mappings.save(
      {
        source_user_id: 'e-' + username,
        source_username: username,
        target_user_id: 'j-' + username,
        target_username: username,
        discord_user_id: owner,
        discord_username: 'crew',
        membership_slot: slot,
      },
      settings,
    );
  }
  store.saveHouseholdAccessChange(owner, settings, {
    kind: 'jellyfin',
    username: 'river',
    disabled: true,
  });
  const stripe = new StripeIntegration(store, {
    now: () => Date.parse(stamp),
    resolveDiscordMember: async (id) => ({ id, username: 'crew' }),
    clientFactory: () => ({
      mode: 'test',
      checkoutIdentityCandidates: async () => [],
      snapshot: async () => ({
        mode: 'test',
        completed_at: stamp,
        products: [],
        subscriptions: [
          {
            id: 'sub_Crew',
            customer_id: 'cus_Crew',
            status: 'active',
            collection_method: 'charge_automatically',
            pause_collection: false,
            cancel_at_period_end: false,
            identity_candidates: [],
            items: [
              { id: 'si_Crew', price_id: 'price_Crew', product_id: 'prod_Crew', quantity: 1 },
            ],
          },
        ],
      }),
    }),
  });
  await stripe.configure({
    sync_enabled: false,
    api_key: stripeKey,
    expected_revision: stripe.status().revision,
  });
  await stripe.sync();
  await stripe.linkCustomer({
    customer_id: 'cus_Crew',
    discord_user_id: owner,
    expected_revision: stripe.status().revision,
  });
  await stripe.stop();
  await service.stop();

  // Retain the old schema and old serialized rows. Encrypt them under a private
  // temporary key in each test instead of shipping a database or reusable key.
  const sql = [
    '-- Generated by generate-household-bdc7d6b.mjs at ' + revision + '.',
    '-- Synthetic values only. seal() uses ephemeral key material in the test.',
  ];
  const schema = store.db
    .prepare('SELECT sql,type,name FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid')
    .all();
  for (const row of schema) sql.push(row.sql + ';');
  const quoted = (value) => "'" + value.replaceAll("'", "''") + "'";
  const literal = (key, value) => {
    if (value === null) return 'NULL';
    if (key === 'expires') return 'unixepoch()+3600';
    if (key === 'age_ms') return String(Date.parse(stamp));
    if (key === 'payload') {
      const report = JSON.parse(value);
      for (const result of report.results ?? []) delete result.timing;
      return quoted(JSON.stringify(report, (field, entry) => (field.endsWith('_ms') ? 0 : entry)));
    }
    if (value instanceof Uint8Array) {
      const data = store.decrypt(value);
      const serialized = JSON.stringify(data);
      const safe =
        key === 'encrypted' && data?.password
          ? serialized.replaceAll(data.password, '$ONE_TIME')
          : serialized;
      return 'seal(' + quoted(safe.replaceAll(stripeKey, '$STRIPE_KEY')) + ')';
    }
    if (typeof value === 'number') return String(value);
    return quoted(value);
  };
  for (const { name, type } of schema) {
    if (type !== 'table') continue;
    for (const row of store.db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()) {
      const values = Object.entries(row).map(([key, value]) => literal(key, value));
      sql.push('INSERT INTO ' + name + ' VALUES (' + values.join(', ') + ');');
    }
  }
  store.close();
  // Normalize generated identifiers and clocks consistently across their references.
  const uuids = new Map();
  const fixture = sql
    .join('\n')
    .replaceAll(job.id, '0123456789abcdef0123456789abcdef')
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => {
      if (!uuids.has(id))
        uuids.set(id, '00000000-0000-4000-8000-' + String(uuids.size + 1).padStart(12, '0'));
      return uuids.get(id);
    })
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, stamp);
  if (!fixture.includes('$ONE_TIME') || fixture.includes(stripeKey))
    throw new Error('Incomplete synthetic export.');
  writeFileSync(new URL('household-bdc7d6b.sql', import.meta.url), fixture + '\n');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
