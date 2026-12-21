import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { catchUpProof } from './catch-up.js';
import { requireOnboardingRoles, selectedPaidTier } from './role-onboarding.js';
import { discordAuthority } from './discord-authority.js';
import { ServiceError } from './errors.js';
import { readLifecycle, saveLifecycle, type AccountLifecycle } from './household-lifecycle.js';
import type { JsonObject, MediaAPI } from './media.js';
import type { Service } from './service.js';
import type { Store } from './store.js';
import type { Settings } from './types.js';

/** Kept in the encrypted lifecycle row. A pending write authorizes observation only. */
export interface CutoverJournal {
  phase: 'disabling' | 'disabled' | 'enabling' | 'enabled';
  job_id: string;
  target_id: string;
  target_server_id: string;
  target_username: string;
  owner?: string;
  slot?: number;
  authority?: string;
  proof: string;
  policy: string;
  notification?: 'sending' | 'sent' | 'unconfirmed' | 'unavailable';
}

const changed = () =>
  new ServiceError('The account pair or its access changed. Review the migration again.');
const uncertain = () =>
  new ServiceError(
    'Emby access could not be confirmed. Check this cutover again to read the account without repeating the change.',
  );
const fresh = () =>
  new ServiceError('Complete a fresh, verified live sync before turning off Emby access.');

function policyKey(policy: JsonObject) {
  const normalized = JSON.stringify(policy, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value,
  );
  return createHash('sha256').update(normalized).digest('hex');
}

/** An explicit administrator access decision relinquishes cutover's undo authority. */
export function releaseCutover(store: Store, server_id: string, user_id: string, username: string) {
  const record = readLifecycle(store, { server_id, user_id, username });
  if (!record.pendingCutover && !record.cutover) return;
  if (record.pendingCutover) record.use_snapshots = record.pendingCutover.use_snapshots;
  delete record.pendingCutover;
  delete record.cutover;
  delete record.cutover_error;
  if (record.state === 'cut_over') record.state = 'migrated';
  saveLifecycle(store, record);
}

type Pair = AccountLifecycle &
  Required<
    Pick<AccountLifecycle, 'last_job_id' | 'target_id' | 'target_server_id' | 'target_username'>
  >;

function verified(record: AccountLifecycle, disable: boolean): asserts record is Pair {
  const { source, cutover: prior, last_job_id: job } = record;
  if (
    !source.server_id ||
    !source.user_id ||
    !source.username ||
    !job ||
    !record.target_id ||
    !record.target_server_id ||
    !record.target_username ||
    !['migrated', 'cut_over'].includes(record.state) ||
    !record.last_synced_at ||
    record.verified_job_id !== job ||
    record.last_outcome !== 'completed'
  )
    throw fresh();
  if (prior && prior.phase !== 'enabled') {
    if (
      prior.job_id !== job ||
      prior.target_id !== record.target_id ||
      prior.target_server_id !== record.target_server_id ||
      prior.target_username !== record.target_username ||
      record.state !== (prior.phase === 'disabling' ? 'migrated' : 'cut_over')
    )
      throw changed();
    return;
  }
  if (!disable) {
    if (prior?.phase !== 'enabled')
      throw new ServiceError('Only a cutover made by Jellyport can be undone.');
    return;
  }
  const synced = Date.parse(record.last_synced_at);
  const age = Date.now() - synced;
  if (
    record.state !== 'migrated' ||
    record.pendingCutover?.job_id !== job ||
    prior?.job_id === job ||
    !(Date.parse(record.pendingCutover.requested_at) <= synced) ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > 10 * 60_000
  )
    throw fresh();
}

function ownership(service: Service, settings: Settings, record: Pair) {
  const { store, profiles } = service;
  const { source, target_id: id, target_server_id: server } = record;
  const auth = store.authState();
  if (
    (!service.demo && (auth?.kind !== 'configured' || auth.serverId !== server)) ||
    store.serverIdentity('emby')?.id !== source.server_id ||
    id === settings.template_user_id ||
    profiles.get('emby', source.user_id, settings)?.family ||
    profiles.get('jellyfin', id, settings)?.family
  )
    throw new ServiceError(
      'Restore the paired servers and select ordinary, non-Family accounts for cutover.',
    );
  const proof = catchUpProof(service, record);
  const from = service.accountAccessOwner(
    'emby',
    source.server_id,
    source.user_id,
    source.username,
    settings,
  );
  if (!from) return { proof };
  if (service.store.hasActiveMemberJob(from.owner)) throw changed();
  return { proof, owner: from.owner, slot: from.slot, authority: discordAuthority(settings) };
}

async function readAccess(
  service: Service,
  settings: Settings,
  record: Pair,
  emby: MediaAPI,
  jellyfin: MediaAPI,
) {
  const target = await jellyfin.user(record.target_id);
  if (
    target.Id !== record.target_id ||
    target.Name !== record.target_username ||
    target.Policy?.IsAdministrator !== false ||
    target.Policy.IsDisabled !== false ||
    (await service.accountAccessServer(jellyfin, 'jellyfin', settings)) !== record.target_server_id
  )
    throw new ServiceError(
      'Confirm the synced Jellyfin account is active and unprotected before cutover.',
    );
  const source = await emby.user(record.source.user_id);
  if (
    source.Id !== record.source.user_id ||
    source.Name !== record.source.username ||
    source.Policy?.IsAdministrator !== false ||
    typeof source.Policy.IsDisabled !== 'boolean' ||
    (await service.accountAccessServer(emby, 'emby', settings)) !== record.source.server_id
  )
    throw changed();
  return source.Policy;
}

export async function cutover(
  service: Service,
  record: AccountLifecycle,
  disable: boolean,
  guard: () => void,
): Promise<{ message: string }> {
  const { store } = service;
  const settings = store.settings();
  let notify: (() => Promise<string>) | undefined;
  const message = await service.withAccountMutation(async () => {
    guard();
    verified(record, disable);
    const prior = record.cutover;
    const owner = ownership(service, settings, record);
    if (
      prior &&
      prior.phase !== 'enabled' &&
      (prior.proof !== owner.proof ||
        prior.owner !== owner.owner ||
        prior.slot !== owner.slot ||
        prior.authority !== owner.authority)
    )
      throw changed();
    if (
      (!prior || prior.phase === 'enabled') &&
      disable &&
      record.pendingCutover?.proof !== owner.proof
    )
      throw changed();
    let saved: AccountLifecycle = record;
    const current = () => isDeepStrictEqual(readLifecycle(store, record.source), saved);
    const check = () => {
      guard();
      if (
        !current() ||
        !isDeepStrictEqual(settings, store.settings()) ||
        !isDeepStrictEqual(owner, ownership(service, settings, record))
      )
        throw changed();
    };
    const save = (journal: CutoverJournal) => {
      const state =
        journal.phase === 'disabled' || journal.phase === 'enabling' ? 'cut_over' : 'migrated';
      saved = { ...record, state, cutover: journal };
      if (record.pendingCutover) saved.use_snapshots = record.pendingCutover.use_snapshots;
      delete saved.pendingCutover;
      delete saved.cutover_error;
      saveLifecycle(store, saved);
    };
    check();
    return service.withClient(settings, 'jellyfin', (jellyfin) =>
      service.withClient(settings, 'emby', async (emby) => {
        let policy = await readAccess(service, settings, record, emby, jellyfin);
        check();
        let journal = prior;
        const active = policy.IsDisabled === false;
        // An opposite request against an uncertain intent only acknowledges
        // unchanged access. The planned policy differs from the original by one flag.
        if (
          (prior?.phase === 'disabling' && !disable) ||
          (prior?.phase === 'enabling' && disable)
        ) {
          if (
            policy.IsDisabled !== disable ||
            prior.policy !== policyKey({ ...policy, IsDisabled: !disable })
          )
            throw uncertain();
          save({ ...prior, phase: disable ? 'disabled' : 'enabled', policy: policyKey(policy) });
          return disable
            ? 'Restore canceled. Emby access remains off.'
            : 'Cutover canceled. Emby access remains on.';
        }
        if (prior?.phase === 'disabled' && active) {
          save({ ...prior, phase: 'enabled' });
          return 'Emby access was already restored. No change was made.';
        }
        if (prior?.phase === 'disabled' && disable) return 'Emby access is already off.';
        if (prior?.phase === 'enabled' && !disable) {
          if (!active) throw changed();
          return 'Emby access is already on.';
        }
        if (prior?.phase !== 'disabling' && prior?.phase !== 'enabling') {
          if (disable !== active || (!disable && (!prior || prior.policy !== policyKey(policy))))
            throw new ServiceError(
              'Emby access was changed independently. Preserve that decision or edit access manually.',
            );
          // Undo grants access. Apply the same current slot and billing limits as
          // a manual enable, leaving observation of an earlier write independent.
          if (!disable && owner.owner) {
            const { owner: id, slot } = owner;
            const member = service.memberships.get(id, settings);
            let paidTier: string | null | undefined;
            if (
              settings.new_subscriber_source === 'mee6_roles' &&
              member?.access_mode !== 'complimentary'
            ) {
              const roles = await requireOnboardingRoles(
                service,
                id,
                settings,
                undefined,
                slot,
                check,
              );
              // Role lookup yielded. Preserve any intervening media or household edit.
              const fresh = await readAccess(service, settings, record, emby, jellyfin);
              roles.guard();
              paidTier = selectedPaidTier(settings, roles.role_ids) ?? null;
              if (
                policyKey(policy) !== policyKey(fresh) ||
                service.memberships.get(id, settings)?.revision !== member?.revision
              )
                throw changed();
            }
            const allowed = service.householdAccessAllowance(id, settings, paidTier);
            if (
              !allowed.active ||
              !slot ||
              slot > allowed.limit ||
              (!member && service.memberships.hasOtherScope(id, settings))
            )
              throw new ServiceError('The current household plan does not cover this account.');
          }
          verified(record, disable);
          const next = { ...policy, IsDisabled: disable };
          journal = {
            ...owner,
            phase: disable ? 'disabling' : 'enabling',
            job_id: record.last_job_id,
            target_id: record.target_id,
            target_server_id: record.target_server_id,
            target_username: record.target_username,
            policy: policyKey(next),
            ...(!disable && prior?.notification ? { notification: prior.notification } : {}),
          };
          save(journal);
          try {
            await emby.setPolicy(record.source.user_id, next);
          } catch {
            // An interrupted response may follow a successful write. Never replay it.
          }
          try {
            policy = await readAccess(service, settings, record, emby, jellyfin);
          } catch {
            throw uncertain();
          }
          check();
        }
        if (
          !journal ||
          journal.policy !== policyKey(policy) ||
          policy.IsDisabled !== (journal.phase === 'disabling')
        )
          throw uncertain();
        if (journal.phase === 'enabling') {
          save({ ...journal, phase: 'enabled' });
          return 'Emby access restored.';
        }
        const done: CutoverJournal = { ...journal, phase: 'disabled' };
        const recipient = owner.owner;
        if (!recipient) {
          save(done);
          return 'Emby access turned off. No confirmed Discord owner.';
        }
        const bot = service.bot;
        if (
          !settings.discord_enabled ||
          !bot?.sendCutover ||
          bot.authority?.() !== owner.authority
        ) {
          save({ ...done, notification: 'unavailable' });
          return 'Emby access turned off. Discord was unavailable.';
        }
        // At most one notification attempt. A crash here or after Discord accepts
        // the DM leaves the durable sending state for administrator review.
        save({ ...done, notification: 'sending' });
        notify = async () => {
          let notification: CutoverJournal['notification'] = 'unconfirmed';
          try {
            const authorize = () => {
              check();
              if (bot !== service.bot || bot.authority?.() !== owner.authority) throw changed();
            };
            authorize();
            await bot.sendCutover!(
              recipient,
              settings.discord_guild_id,
              record.target_username,
              settings.jellyfin_public_url,
              authorize,
            );
            notification = 'sent';
          } catch {
            /* Never expose provider errors or send twice. */
          }
          if (current()) save({ ...done, notification });
          return notification === 'sent'
            ? 'Discord owner notified.'
            : 'Discord delivery could not be confirmed.';
        };
        return 'Emby access turned off.';
      }),
    );
  });
  return { message: notify ? message + ' ' + (await notify()) : message };
}
