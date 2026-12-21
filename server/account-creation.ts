import { validateCredentialMessageOptions, validatePasswordOptions } from './credentials.js';
import { discordAuthority } from './discord-authority.js';
import { ServiceError } from './errors.js';
import { normalizeJellyfinUrl } from './jellyfin-auth.js';
import { caseFold } from './matching.js';
import type { MediaAPI, MediaUser } from './media.js';
import { requireOnboardingRoles } from './role-onboarding.js';
import type { JobRequest, Service } from './service.js';
import { sameReviewSettings } from './settings.js';
import type { Settings } from './types.js';

export interface CreateAccountInput {
  username: string;
  discord_user_id?: string | null;
  expected_discord_username?: string;
}

// Persisted only in the encrypted creation request. A custom name never
// authorizes recovering, adopting, or migrating an existing account.
export interface SelectedOwner {
  username: string;
  server_id: string;
  scope: string;
}

type Identity = { id?: string; username: string };
const changed = () => new ServiceError('The selected Discord member changed. Select them again.');

function exact(identity: Identity, owner: string, expected: string) {
  if (!expected || identity.id !== owner || identity.username !== expected) throw changed();
}

function assertOwnerAvailable(
  service: Service,
  owner: string,
  settings: Settings,
  selected: boolean,
) {
  if (
    selected ? service.resolveDiscordMappings(owner).length : service.resolveDiscordMapping(owner)
  )
    throw new ServiceError(
      'This Discord user has an approved Emby mapping. Use migration to preserve their existing data.',
    );
  const owners = service.mediaOwnerships.forOwner(owner, settings);
  if (owners.some((record) => record.kind === 'emby'))
    throw new ServiceError(
      'This member already has confirmed Emby accounts. Start migration from Users to preserve their history.',
    );
  if (
    service.store.link(owner) ||
    owners.some((record) => record.kind === 'jellyfin' && record.slot === 1)
  )
    throw new ServiceError(
      'This member already has a confirmed Jellyfin account. Manage it from Users or review their additional membership slots.',
    );
}

function assertAuthority(service: Service, owner: string, settings: Settings, revision?: string) {
  const current = service.store.settings();
  const member = service.memberships.get(owner, current);
  if (
    (!service.demo && service.store.authState()?.kind !== 'configured') ||
    !settings.discord_enabled ||
    !settings.discord_guild_id ||
    !sameReviewSettings(settings, current) ||
    service.bot?.authority?.() !== discordAuthority(settings) ||
    service.discordAuthorityState(owner, current) !== 'current' ||
    (!member && service.memberships.hasOtherScope(owner, current)) ||
    member?.revision !== revision ||
    member?.new_subscriber_pending ||
    service.store.hasActiveMemberJob(owner)
  )
    throw changed();
  const allowance = service.householdAccessAllowance(owner, current);
  if (!allowance.active || allowance.limit < 1)
    throw new ServiceError('This membership does not allow a new Jellyfin account.');
}

async function confirmSelection(
  service: Service,
  owner: string,
  expected: string,
  settings: Settings,
  guard: () => void,
) {
  guard();
  const bot = service.bot;
  if (!bot) throw changed();
  if (settings.new_subscriber_source === 'mee6_roles') {
    try {
      await requireOnboardingRoles(service, owner, settings, undefined, 1, guard);
    } catch (error) {
      guard();
      if (!(error instanceof ServiceError))
        throw new ServiceError(
          `Discord could not verify @${expected}. Check the bot’s member access.`,
        );
      throw new ServiceError(
        `Verify @${expected}’s paid tier, Verified Crewmember and Blackbeard ToS in Discord.`,
      );
    }
  }
  const identity = await bot
    .recipientIdentity(owner, service.recipientRequiresMembershipRole(owner))
    .catch(() => {
      throw new ServiceError(`Discord could not verify @${expected}. Select the member again.`);
    });
  guard();
  if (service.bot !== bot) throw changed();
  exact(identity, owner, expected);
}

function assertUnused(service: Service, name: string, settings: Settings) {
  const local = service.store.account(name);
  if (
    (local && local.status !== 'rejected') ||
    service.store.links().some((link) => caseFold(link.username) === caseFold(name)) ||
    service.mediaOwnerships
      .list(settings)
      .some((record) => record.kind === 'jellyfin' && caseFold(record.username) === caseFold(name))
  )
    throw new ServiceError(
      'This Jellyfin username already has an account record. Review the existing account or choose a fresh username.',
    );
}

function assertServer(service: Service, settings: Settings, id: unknown): asserts id is string {
  const auth = service.store.authState();
  if (
    typeof id !== 'string' ||
    !id ||
    (auth?.kind === 'configured' &&
      (id !== auth.serverId ||
        normalizeJellyfinUrl(settings.jellyfin_url) !== normalizeJellyfinUrl(auth.serverUrl)))
  )
    throw new ServiceError(
      'The paired Jellyfin connection changed. Restore it before creating accounts.',
    );
}

export async function prepareCreation(
  service: Service,
  input: CreateAccountInput,
  authorize: () => void,
  signal: AbortSignal | undefined,
  validateRecipient: (id: string) => Promise<Identity>,
  checkTarget: (users: MediaUser[]) => MediaUser | null,
  checkTemplate: (client: MediaAPI, settings: Settings) => Promise<unknown>,
) {
  const { username, discord_user_id: owner } = input;
  const settings = service.store.settings();
  // Older clients only sent the selected member's ID for a same-name account.
  // A missing display field cannot exempt that account from the role checks.
  const expected =
    input.expected_discord_username ??
    (owner && settings.new_subscriber_source === 'mee6_roles' ? username : undefined);
  const selected = expected !== undefined;
  if (selected && !owner) throw changed();
  const auth = JSON.stringify(service.store.authState());
  const member = owner ? service.memberships.get(owner, settings) : null;
  const guard = () => {
    signal?.throwIfAborted();
    authorize();
    if (
      !sameReviewSettings(settings, service.store.settings()) ||
      auth !== JSON.stringify(service.store.authState())
    )
      throw new ServiceError('Configuration changed. Review account creation again.');
    const status = service.store.account(username)?.status ?? '';
    if (['clone_uncertain', 'clone_incomplete'].includes(status))
      throw new ServiceError(
        'This account is an incomplete clone. Inspect its identity and restrictions in Jellyfin before continuing, or choose a fresh clone username. Default account recovery cannot replace its restrictions.',
      );
    if (['uncertain', 'provisioning'].includes(status))
      throw new ServiceError(
        'An earlier account creation is incomplete or uncertain. Inspect Recover account before retrying this username.',
      );
    if (service.mappings.getForTarget(null, username, settings))
      throw new ServiceError(
        'This Jellyfin account or username is reserved by another approved Emby mapping. Use that mapping instead.',
      );
    if (owner) {
      if (service.memberships.get(owner, settings)?.revision !== member?.revision)
        throw new ServiceError('The membership changed. Review account creation again.');
      if (member?.active === false)
        throw new ServiceError(
          'This membership is inactive. Review and activate its tier before creating an account.',
        );
      if (member?.new_subscriber_pending)
        throw new ServiceError(
          'This member has an enrollment hold. Review their membership and Jellyfin opt-in before creating an account.',
        );
      assertOwnerAvailable(service, owner, settings, selected);
      if (selected) assertAuthority(service, owner, settings, member?.revision);
    }
    validatePasswordOptions(settings);
    validateCredentialMessageOptions(settings);
  };
  guard();
  if (owner && !selected) {
    const identity = await validateRecipient(owner);
    guard();
    if (username !== identity.username)
      throw new ServiceError(
        "Use the recipient's Discord username, not their server nickname or display name.",
      );
  }
  const server_id = await service.withClient(
    settings,
    'jellyfin',
    async (client) => {
      const info = await client.systemInfo();
      guard();
      assertServer(service, settings, info.Id);
      const users = await client.users();
      guard();
      if (checkTarget(users))
        throw new ServiceError(
          'This Jellyfin username already exists. Manage the existing account from Users, or inspect Recover account for an incomplete creation.',
        );
      await checkTemplate(client, settings);
      guard();
      return info.Id;
    },
    signal,
  );
  guard();
  if (owner && selected) {
    await confirmSelection(service, owner, expected, settings, guard);
    guard();
    assertUnused(service, username, settings);
  }
  const selection = selected
    ? { username: expected, server_id, scope: service.mediaOwnerships.scope(settings) }
    : undefined;
  return { member, guard, selection };
}

export function guardSelectedCreation(
  service: Service,
  kind: string,
  request: JobRequest,
  settings: Settings,
) {
  const pin = request.selected_owner;
  if (
    !pin &&
    kind === 'create' &&
    request.discord_user_id &&
    settings.new_subscriber_source === 'mee6_roles' &&
    !request.role_onboarding &&
    !request.new_subscriber_policy_revision
  )
    throw changed();
  if (!pin) return;
  const owner = request.discord_user_id,
    name = request.username;
  if (
    !owner ||
    !name ||
    kind !== 'create' ||
    (request.membership_slot ?? 1) !== 1 ||
    request.source_user_id ||
    request.recovery_mapping_source_id ||
    request.mapping_id ||
    request.migration_destination ||
    request.migration_source ||
    request.automatic_subscription_source ||
    request.role_id ||
    request.access_disabled !== undefined ||
    request.recover_target_id ||
    request.role_onboarding ||
    request.new_subscriber_policy_revision ||
    request.clone_source
  )
    throw changed();

  const current = () => {
    assertAuthority(service, owner, settings, request.membership_revision);
    if (service.mediaOwnerships.scope(settings) !== pin.scope) throw changed();
    assertServer(service, settings, pin.server_id);
  };
  const fresh = () => {
    current();
    assertOwnerAvailable(service, owner, settings, true);
    assertUnused(service, name, settings);
  };
  const assertServerLive = async (client: MediaAPI) => {
    if ((await client.systemInfo()).Id !== pin.server_id)
      throw new ServiceError('The paired Jellyfin server changed. Review account creation again.');
  };
  let existing = new Set<string>();
  const beforeCreate = async (client: MediaAPI, guard: () => void) => {
    fresh();
    const users = await client.users();
    if (users.some((user) => caseFold(user.Name) === caseFold(name)))
      throw new ServiceError(
        'An existing Jellyfin account appeared. Review its identity manually.',
      );
    existing = new Set(users.map((user) => user.Id));
    await assertServerLive(client);
    await confirmSelection(service, owner, pin.username, settings, guard);
    guard();
    fresh();
  };
  const checkCreated = (target: MediaUser) => {
    if (
      !target.Id ||
      target.Name !== name ||
      existing.has(target.Id) ||
      target.Id === settings.template_user_id ||
      service.store.linkForRemote(target.Id) ||
      service.mappings.getForTarget(target.Id, name, settings) ||
      service.mediaOwnerships.get('jellyfin', pin.server_id, target.Id, settings)
    )
      throw new ServiceError(
        'Jellyfin did not return a fresh account. Inspect account creation before retrying.',
      );
  };
  const verify = async (client: MediaAPI, target: MediaUser, guard: () => void) => {
    await assertServerLive(client);
    const live = await client.user(target.Id);
    guard();
    if (
      live.Id !== target.Id ||
      live.Policy?.IsAdministrator !== false ||
      live.Policy.IsDisabled !== false
    )
      throw new ServiceError(
        'The new Jellyfin account could not be verified. Inspect it before retrying.',
      );
    checkCreated(live);
    current();
    assertOwnerAvailable(service, owner, settings, true);
    const local = service.store.account(name);
    if (local?.status !== 'provisioning' || local.remote_id !== target.Id)
      throw new ServiceError('The account creation record changed. Inspect it before retrying.');
  };
  return {
    beforeCreate,
    checkCreated,
    verify,
    identity: (identity: Identity) => exact(identity, owner, pin.username),
    async finish(
      client: MediaAPI,
      target: MediaUser,
      guard: () => void,
      jobId: string,
      password: string | null,
      publicUrl: string,
      message?: string,
    ) {
      if (!password) throw changed();
      await confirmSelection(service, owner, pin.username, settings, guard);
      await verify(client, target, guard);
      guard();
      service.store.transaction(() => {
        service.store.saveLink(owner, name, target.Id);
        service.store.saveCredentials(jobId, name, password, publicUrl, message);
        service.store.saveAccount(name, target.Id, 'ready');
      });
    },
    delivery(target: string, id: string, username: string) {
      current();
      exact({ id, username }, owner, pin.username);
      const link = service.store.link(owner);
      if (link?.remote_id !== target || link.username !== name) throw changed();
    },
  };
}
