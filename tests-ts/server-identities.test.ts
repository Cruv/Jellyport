import { it, expect } from 'vitest';
import { stripeAuthorityScope } from '../server/stripe-entitlements.js';
import { NewSubscriberPolicy } from '../server/new-subscriber-policy.js';
import { migrationSourceScope } from '../server/media-server-identity.js';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { MediaOwnerships } from '../server/media-ownership.js';
import { UserMappings } from '../server/user-mappings.js';
import { AccountProfiles } from '../server/account-profiles.js';
import { AccountRoles } from '../server/account-roles.js';
import { Memberships } from '../server/memberships.js';
import { AccountRenames } from '../server/account-rename.js';
it('retains encrypted relationships and recovery when verified Emby and Jellyfin endpoints move repeatedly across restarts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-f11-'));
  const owner = '4000001';
  const oldE = 'https://source.example.test';
  const oldJ = 'https://target.example.test';
  let store = new Store(directory);
  function pair(serverUrl: string) {
    const state = store.resetAuth(serverUrl);
    assert.ok(!state.previousServerId || state.previousServerId === 'J');
    assert.ok(
      store.completeAuth(
        state.generation,
        { kind: 'configured', serverId: 'J', serverUrl, apiKeyName: 'test' },
        (s) => ({ ...s, jellyfin_url: serverUrl }),
      ),
    );
  }
  function read() {
    store.close();
    store = new Store(directory);
    const settings = store.settings();
    const auth = store.authState();
    assert.equal(auth?.kind === 'configured' && auth.serverId, 'J');
    const owners = new MediaOwnerships(store),
      mappings = new UserMappings(store),
      roles = new AccountRoles(store);
    const visible = owners.list(settings, { emby: 'E', jellyfin: 'J' });
    assert.equal(owners.forOwner(owner, settings).length, visible.length);
    assert.equal(!!owners.get('emby', 'E', 'e-1', settings), visible.length === 2);
    assert.equal(!!owners.get('jellyfin', 'J', 'j-1', settings), visible.length === 2);
    assert.equal(owners.get('emby', 'UNKNOWN', 'e-1', settings), null);
    assert.equal(!!mappings.getForSource('e-1', settings), mappings.list(settings).length === 1);
    assert.equal(
      !!mappings.getForTarget('j-1', 'Alice', settings),
      mappings.list(settings).length === 1,
    );
    return {
      owners: visible.length,
      exceptions: owners.exceptions(settings).size,
      mappings: mappings.list(settings).length,
      families: new AccountProfiles(store).list(settings).filter((p) => p.family).length,
      memberships: new Memberships(store).list(settings).length,
      roles: roles.list(settings).length,
      assignments: roles.assignments(settings).length,
      rename: !!new AccountRenames(store, mappings, roles).get('j-1', settings),
      link: !!store.link(owner),
      bindingMatches:
        store.accountIdentityBinding('link', 'j-1')?.server_url === settings.jellyfin_url,
    };
  }
  try {
    pair(oldJ);
    // Pre-upgrade: authenticated Jellyfin pairing, no resolver rows.
    store.db.prepare('DELETE FROM media_server_identities').run();
    store.saveSettings({
      ...store.settings(),
      auto_create_new_subscribers: true,
      emby_url: oldE,
      discord_guild_id: '32100001',
      discord_member_role_id: '800001',
    });
    const s = store.settings(),
      owners = new MediaOwnerships(store),
      mappings = new UserMappings(store),
      roles = new AccountRoles(store);
    owners.save(
      [
        {
          kind: 'emby',
          server_id: 'E',
          account_id: 'e-1',
          username: 'Alias',
          slot: 1,
          discord_user_id: owner,
        },
        {
          kind: 'jellyfin',
          server_id: 'J',
          account_id: 'j-1',
          username: 'Alice',
          slot: 1,
          discord_user_id: owner,
        },
      ],
      s,
    );
    owners.annotate(
      'discord:' + owner,
      { kind: 'approved', note: 'synthetic', approved_at: new Date().toISOString() },
      s,
    );
    mappings.save(
      {
        source_user_id: 'e-1',
        source_username: 'Alias',
        target_user_id: 'j-1',
        target_username: 'Alice',
        discord_user_id: owner,
        discord_username: 'sample',
      },
      s,
    );
    new Memberships(store).save(
      { discord_user_id: owner, base_username: 'Alice', tier_id: 'sloop', account_limit: 1 },
      s,
    );
    const profiles = new AccountProfiles(store);
    profiles.save({ kind: 'emby', user_id: 'e-1', family: true, owner_name: '', notes: '' }, s);
    profiles.save({ kind: 'jellyfin', user_id: 'j-1', family: true, owner_name: '', notes: '' }, s);
    const role = roles.save(
      {
        name: 'Test',
        parameters: {
          policy: { EnableAllFolders: true },
          configuration: { EnableNextEpisodeAutoPlay: false },
          display: null,
        },
      },
      s,
    );
    roles.assign(role.id, role.revision, [{ Id: 'j-1', Name: 'Alice' }], s);
    store.saveLink(owner, 'Alice', 'j-1');
    store.saveAccount('Alice', 'j-1', 'ready', 'synthetic-account-password');
    store.saveAccount('Pending', null, 'creating', 'synthetic-pending-password');
    store.saveHouseholdAccessChange(owner, s, {
      kind: 'jellyfin',
      username: 'Alice',
      disabled: true,
    });
    const policy = new NewSubscriberPolicy(store).activation(s);
    const billing = stripeAuthorityScope(store);
    const sourceScope = migrationSourceScope(store, s, 'E');
    const pin = new AccountRenames(store, mappings, roles).prepare(
      {
        user_id: 'j-1',
        server_id: 'J',
        old_username: 'Alice',
        username: 'Alicia',
        configuration_hash: 'a'.repeat(64),
      },
      s,
    );
    store.saveCredentials('job-a', 'Alice', 'synthetic-reveal', oldJ);
    const credentials = store.revealCredentials('job-a', 'session-a');
    const initial = read();
    assert.deepEqual(initial, {
      owners: 2,
      exceptions: 1,
      mappings: 1,
      families: 2,
      memberships: 1,
      roles: 1,
      assignments: 1,
      rename: true,
      link: true,
      bindingMatches: true,
    });
    const movedE = 'https://moved-source.example.test';
    const movedJ = 'https://moved-target.example.test';
    expect(() =>
      store.saveSettings({ ...store.settings(), emby_url: movedE }, 'replacement'),
    ).toThrow(/server changed/);
    expect(store.settings().emby_url).toBe(oldE);
    expect(store.serverIdentity('emby')).toBeNull();
    store.saveSettings({ ...store.settings(), emby_url: movedE }, 'E');
    assert.deepEqual(read(), initial);
    pair(movedJ);
    assert.deepEqual(read(), initial);
    expect(store.serverIdentity('emby')).toEqual({ id: 'E', address: movedE, storage: oldE });
    expect(store.serverIdentity('jellyfin')).toEqual({ id: 'J', address: movedJ, storage: oldJ });
    expect(store.accountIdentityBinding('account', 'pending')).toMatchObject({
      remote_id: null,
      server_url: movedJ,
      server_id: 'J',
    });
    expect(store.account('Pending')?.status).toBe('creating');
    expect(store.accountPassword(store.account('Pending')!)).toBe('synthetic-pending-password');
    expect(store.householdAccessChanges(owner, store.settings())).toMatchObject([
      { kind: 'jellyfin', disabled: true },
    ]);
    expect(new NewSubscriberPolicy(store).activation(store.settings())).toEqual(policy);
    expect(stripeAuthorityScope(store)).toBe(billing);
    expect(migrationSourceScope(store, store.settings(), 'E')).toBe(sourceScope);
    store.saveSettings({ ...store.settings(), emby_url: oldE }, 'E');
    pair(oldJ);
    assert.deepEqual(read(), initial);
    pair(movedJ);
    const current = store.settings();
    const renames = new AccountRenames(store, new UserMappings(store), new AccountRoles(store));
    expect(renames.get('j-1', current)).toEqual(pin);
    expect(() => renames.commit(pin, current)).toThrow(/pending account credentials/);
    expect(store.revealCredentials('job-a', 'session-b')).toEqual([]);
    expect(store.revealCredentials('job-a', 'session-a')).toEqual(credentials);
    store.consumeCredentialReceipt('job-a', 'session-a');
    renames.commit(pin, current);
    expect(store.link(owner)?.username).toBe('Alicia');
    expect(store.accountPassword(store.account('Alicia')!)).toBe('synthetic-account-password');
    expect(new UserMappings(store).getForSource('e-1', current)?.target_username).toBe('Alicia');
    expect(new AccountRoles(store).getAssignment('j-1', current)?.username).toBe('Alicia');
    expect(new MediaOwnerships(store).get('jellyfin', 'J', 'j-1', current)?.username).toBe(
      'Alicia',
    );
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('uses matching encrypted source pins on upgrade and fails closed on conflicting server evidence', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jellyport-source-pin-'));
  const store = new Store(directory);
  try {
    const settings = {
      ...store.settings(),
      emby_url: 'https://original.example.test',
      emby_api_key: 'synthetic',
    };
    store.saveSettings(settings);
    function add(id: string, server: string, url = settings.emby_url) {
      const scope = migrationSourceScope(store, { ...settings, emby_url: url }, server);
      store.db
        .prepare(
          'INSERT INTO migration_submissions(job_id,source_ids,source_scope) VALUES (?,\'["source"]\',?)',
        )
        .run(id, scope);
      store.db.prepare('INSERT INTO migration_source_bindings VALUES (?,?)').run(
        id,
        store.encrypt({
          bindings: { source: { server_id: server, user_id: 'source', username: 'Alice' } },
          migration_scope: 'watched_only',
        }),
      );
    }
    add('retired', 'previous', 'https://retired.example.test');
    add('one', 'E');
    expect(() => store.assertMediaIdentity('emby', settings, 'replacement')).toThrow(
      /Emby server changed/,
    );
    expect(store.serverIdentity('emby')).toBeNull();
    add('two', 'other');
    expect(() => store.assertMediaIdentity('emby', settings, 'E')).toThrow(/Emby server changed/);
    expect(store.serverIdentity('emby')).toBeNull();
    store.db.prepare("DELETE FROM migration_source_bindings WHERE job_id='two'").run();
    store.assertMediaIdentity('emby', settings, 'E');
    expect(store.serverIdentity('emby')).toMatchObject({ id: 'E', address: settings.emby_url });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
