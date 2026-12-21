import { createHash, randomUUID } from 'node:crypto';
import { ServiceError } from './errors.js';
import { normalizeJellyfinUrl } from './jellyfin-auth.js';
import type { Store } from './store.js';
import type { Settings } from './types.js';
import { renderAccountUsername, type AccountNaming } from './account-naming.js';
import { discordAuthority } from './discord-authority.js';

export interface MembershipTier {
  id: string;
  name: string;
  plan_name: string;
  account_limit: number;
}
export const DEFAULT_MEMBERSHIP_TIERS: MembershipTier[] = [
  { id: 'sloop', name: 'Sloop', plan_name: 'Sloop Crewman Plan', account_limit: 1 },
  { id: 'brigantine', name: 'Brigantine', plan_name: 'Brigantine Crewman Plan', account_limit: 2 },
  { id: 'galleon', name: 'Galleon', plan_name: 'Galleon Crewman Plan', account_limit: 3 },
];
export type MembershipAccessMode = 'subscription' | 'complimentary';
export interface MembershipInput {
  discord_user_id: string;
  base_username: string;
  tier_id: string;
  account_limit: number;
  /** Omitted legacy inputs retain subscription-managed behavior. */
  access_mode?: MembershipAccessMode;
  /** Legacy decisions default to true. New reviewed members explicitly opt in. */
  provision_jellyfin?: boolean;
  /** Server-only enrollment guard. Only explicit admin opt-in or verified
   * completion may clear it; a report deletion/restart supplies no authority. */
  new_subscriber_pending?: true;
  active?: boolean;
  inactive_reason?: 'cancel' | 'expire';
}
export interface Membership extends MembershipInput {
  access_mode: MembershipAccessMode;
  server_url: string;
  server_id?: string;
  revision: string;
  /** Undefined for decisions from releases that did not record provenance. */
  discord_authority?: string;
}

function text(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    [...value].length <= maximum &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}
function tierId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
}
export function validateMembershipSlot(slot: number): number {
  if (!Number.isInteger(slot) || slot < 1 || slot > 3)
    throw new ServiceError('Membership account slots must be between 1 and 3.');
  return slot;
}
export function validateMembershipTiers(value: unknown): MembershipTier[] {
  if (!Array.isArray(value) || !value.length || value.length > 20)
    throw new ServiceError('Configure between 1 and 20 membership tiers.');
  const ids = new Set<string>();
  const plans = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new ServiceError('Membership tiers contain invalid fields.');
    const item = entry as Record<string, unknown>;
    if (
      Object.keys(item).sort().join(',') !== 'account_limit,id,name,plan_name' ||
      !tierId(item.id) ||
      !text(item.name, 64) ||
      !text(item.plan_name, 100) ||
      typeof item.account_limit !== 'number'
    )
      throw new ServiceError('Membership tiers contain invalid fields.');
    validateMembershipSlot(item.account_limit);
    const idKey = item.id.toLowerCase();
    const planKey = item.plan_name.toLowerCase();
    if (ids.has(idKey) || plans.has(planKey))
      throw new ServiceError('Membership tier IDs and subscription plan names must be unique.');
    ids.add(idKey);
    plans.add(planKey);
    return {
      id: item.id,
      name: item.name,
      plan_name: item.plan_name,
      account_limit: item.account_limit,
    };
  });
}
/** Exact configured plan names only; unrelated or future plans require administrator review. */
export function resolveMembershipTier(
  planName: string,
  tiers: MembershipTier[] = DEFAULT_MEMBERSHIP_TIERS,
): MembershipTier | null {
  if (typeof planName !== 'string') return null;
  const key = planName.trim().toLowerCase();
  const tier = validateMembershipTiers(tiers).find((item) => item.plan_name.toLowerCase() === key);
  return tier ? structuredClone(tier) : null;
}
export function membershipUsername(
  baseUsername: string,
  slot: number,
  policy: AccountNaming = {},
): string {
  try {
    return renderAccountUsername(baseUsername, slot, policy);
  } catch (error) {
    throw new ServiceError((error as Error).message);
  }
}
function validateInput(value: MembershipInput): void {
  if (
    !value ||
    typeof value.discord_user_id !== 'string' ||
    !/^[0-9]{5,22}$/.test(value.discord_user_id) ||
    !tierId(value.tier_id) ||
    (value.access_mode !== undefined &&
      !['subscription', 'complimentary'].includes(value.access_mode)) ||
    (value.active !== undefined && typeof value.active !== 'boolean') ||
    (value.provision_jellyfin !== undefined && typeof value.provision_jellyfin !== 'boolean') ||
    (value.new_subscriber_pending !== undefined && value.new_subscriber_pending !== true) ||
    (value.inactive_reason !== undefined && !['cancel', 'expire'].includes(value.inactive_reason))
  )
    throw new ServiceError('The membership contains invalid identity fields.');
  validateMembershipSlot(value.account_limit);
  membershipUsername(value.base_username, value.account_limit);
}
type ServerScope = { server_url: string; server_id?: string };
function scope(store: Store, settings: Settings): ServerScope | null {
  if (!settings.jellyfin_url) return null;
  const server_url = store.relationshipUrl('jellyfin', settings);
  const auth = store.authState();
  if (auth?.kind === 'configured') {
    if (normalizeJellyfinUrl(auth.serverUrl) !== normalizeJellyfinUrl(settings.jellyfin_url))
      return null;
    return { server_url, server_id: auth.serverId };
  }
  return { server_url };
}
function recordId(value: ServerScope & { discord_user_id: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([value.server_url, value.server_id ?? null, value.discord_user_id]))
    .digest('hex');
}
function sameScope(membership: Membership, server: ServerScope): boolean {
  return membership.server_url === server.server_url && membership.server_id === server.server_id;
}

/** Encrypted entitlement decisions, independent of usernames and scoped to the configured server. */
export class Memberships {
  constructor(readonly store: Store) {}
  private record(id: string, value: Membership): Membership {
    validateInput(value);
    if (
      !text(value.server_url, 2048) ||
      normalizeJellyfinUrl(value.server_url) !== value.server_url ||
      (value.server_id !== undefined && !text(value.server_id, 256)) ||
      (value.discord_authority !== undefined && !/^[a-f0-9]{64}$/.test(value.discord_authority)) ||
      !text(value.revision, 128) ||
      recordId(value) !== id
    )
      throw new ServiceError('The saved membership contains invalid server identity fields.');
    return {
      discord_user_id: value.discord_user_id,
      base_username: value.base_username,
      tier_id: value.tier_id,
      account_limit: value.account_limit,
      access_mode: value.access_mode ?? 'subscription',
      provision_jellyfin: value.provision_jellyfin ?? true,
      ...(value.new_subscriber_pending ? { new_subscriber_pending: true as const } : {}),
      active: value.active ?? true,
      ...(value.active === false && value.inactive_reason
        ? { inactive_reason: value.inactive_reason }
        : {}),
      server_url: value.server_url,
      ...(value.server_id ? { server_id: value.server_id } : {}),
      revision: value.revision,
      ...(value.discord_authority ? { discord_authority: value.discord_authority } : {}),
    };
  }
  private records(): Membership[] {
    const records = this.store.membershipRecords<Membership>();
    if (records.length > 10_000) throw new ServiceError('Too many saved memberships.');
    return records.map(({ id, value }) => this.record(id, value));
  }
  list(settings: Settings): Membership[] {
    const server = scope(this.store, settings);
    if (!server) return [];
    return this.records()
      .filter((value) => sameScope(value, server))
      .sort(
        (a, b) =>
          a.base_username.localeCompare(b.base_username) ||
          a.discord_user_id.localeCompare(b.discord_user_id),
      );
  }
  reconciliationPage(settings: Settings, after: string, limit: number) {
    const server = scope(this.store, settings);
    if (!server) return { owners: [], next: '' };
    const page = this.store.membershipRecordsPage<Membership>(after, limit + 1);
    return {
      owners: page
        .slice(0, limit)
        .map(({ id, value }) => this.record(id, value))
        .filter((member) => sameScope(member, server))
        .map((member) => member.discord_user_id),
      next: page.length > limit ? page[limit - 1]!.id : '',
    };
  }
  get(discordId: string, settings: Settings): Membership | null {
    const server = scope(this.store, settings);
    if (!server) return null;
    const id = recordId({ ...server, discord_user_id: discordId });
    const row = this.store.db.prepare('SELECT encrypted FROM memberships WHERE id=?').get(id);
    // Membership guards run before individual media writes: read and authenticate
    // only this member, without caching decisions that may change during a job.
    return row
      ? this.record(id, this.store.decrypt<Membership>(row.encrypted as Uint8Array))
      : null;
  }
  /** Scoped records must never be mistaken for an unscoped legacy single-account member. */
  hasOtherScope(discordId: string, settings: Settings): boolean {
    const server = scope(this.store, settings);
    return this.store.ownerRecords<Membership>('memberships', discordId).some(({ id, value }) => {
      const member = this.record(id, value);
      return member.discord_user_id === discordId && (!server || !sameScope(member, server));
    });
  }
  approveDiscordAuthority(discordId: string, settings: Settings, revision: string): void {
    const existing = this.get(discordId, settings);
    if (!existing || existing.revision !== revision)
      throw new ServiceError('The saved membership changed. Review this household again.');
    this.store.saveMembershipRecord(recordId(existing), {
      ...existing,
      discord_authority: discordAuthority(settings),
      revision: randomUUID(),
    });
  }
  /** Revoke only the exact automatic enrollment that a failed job created.
   * Configuration may have changed while its upstream request was pending; do
   * not resolve current pairing state or rewrite a different/newer decision. */
  holdProvisioning(original: Membership): boolean {
    return this.finishEnrollment(original, false);
  }
  completeProvisioning(original: Membership): boolean {
    return this.finishEnrollment(original, true);
  }
  private finishEnrollment(original: Membership, successful: boolean): boolean {
    const id = recordId(original);
    const expected = this.record(id, original);
    if (!expected.new_subscriber_pending) return false;
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.store.db.prepare('SELECT encrypted FROM memberships WHERE id=?').get(id);
      const current = row
        ? this.record(id, this.store.decrypt<Membership>(row.encrypted as Uint8Array))
        : null;
      if (!current || current.revision !== expected.revision || !current.new_subscriber_pending) {
        this.store.db.exec('COMMIT');
        return false;
      }
      const { new_subscriber_pending: _pending, ...settled } = current;
      this.store.saveMembershipRecord(id, {
        ...settled,
        provision_jellyfin: successful && current.provision_jellyfin,
        revision: randomUUID(),
      });
      this.store.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
  }
  save(input: MembershipInput, settings: Settings, expectedRevision?: string): Membership {
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const saved = this.saveInTransaction(input, settings, expectedRevision);
      this.store.db.exec('COMMIT');
      return saved;
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** The caller owns one synchronous transaction containing the reviewed
   * entitlement decision and the queued work that consumes its final revision. */
  saveInTransaction(
    input: MembershipInput,
    settings: Settings,
    expectedRevision?: string,
  ): Membership {
    validateInput(input);
    const server = scope(this.store, settings);
    if (!server) throw new ServiceError('Configure Jellyfin before creating memberships.');
    const existing = this.get(input.discord_user_id, settings);
    if (expectedRevision !== undefined && existing?.revision !== expectedRevision)
      throw new ServiceError('The membership changed. Review it before retrying.');
    if (
      !existing &&
      Number(this.store.db.prepare('SELECT count(*) AS count FROM memberships').get()?.count) >=
        10_000
    )
      throw new ServiceError('Too many saved memberships.');
    if (
      existing &&
      existing.base_username === input.base_username &&
      existing.tier_id === input.tier_id &&
      existing.account_limit === input.account_limit &&
      existing.access_mode === (input.access_mode ?? 'subscription') &&
      existing.provision_jellyfin === (input.provision_jellyfin ?? true) &&
      existing.new_subscriber_pending === input.new_subscriber_pending &&
      existing.active === (input.active ?? true) &&
      existing.inactive_reason === (input.active === false ? input.inactive_reason : undefined)
    ) {
      return existing;
    }
    const membership: Membership = {
      discord_user_id: input.discord_user_id,
      base_username: input.base_username,
      tier_id: input.tier_id,
      account_limit: input.account_limit,
      access_mode: input.access_mode ?? 'subscription',
      provision_jellyfin: input.provision_jellyfin ?? true,
      ...(input.new_subscriber_pending ? { new_subscriber_pending: true as const } : {}),
      active: input.active ?? true,
      ...(input.active === false && input.inactive_reason
        ? { inactive_reason: input.inactive_reason }
        : {}),
      ...server,
      revision: randomUUID(),
      ...(!existing
        ? { discord_authority: discordAuthority(settings) }
        : existing.discord_authority
          ? { discord_authority: existing.discord_authority }
          : {}),
    };
    this.store.saveMembershipRecord(recordId(membership), membership);
    return membership;
  }
}
