import { stripeMatches } from './stripe-matches.js';
import type { IdentityDiscordMember } from './identity-review-types.js';
import { createHash, randomUUID } from 'node:crypto';
import { ServiceError, StripePriceReviewRequired } from './errors.js';
import { DEFAULT_MEMBERSHIP_TIERS, Memberships } from './memberships.js';
import { MediaOwnerships } from './media-ownership.js';
import {
  canonicalMembershipAccessTargets,
  membershipAccessTargets,
  type MembershipAccessTarget,
} from './membership-access-targets.js';
import { discordAuthority } from './discord-authority.js';
import {
  StripeClient,
  StripeClientError,
  type StripeSnapshot,
  type StripeIdentityCandidate,
  type StripePaidPeriod,
} from './stripe-client.js';
import type { Store } from './store.js';
import {
  StripeEntitlements,
  freshStripeInvoice,
  stripeAuthority,
  stripeAuthorityScope,
  stripeBillingDecisions,
  type StripeEntitlementCheck,
  type StripeEntitlementFact,
} from './stripe-entitlements.js';
import {
  stripeBillingInventory,
  stripeOwnerInventoryDigest,
  type StripeOwnerEvidence,
} from './stripe-verification.js';
import {
  StripeRoleCleanup,
  validCleanupRoles,
  type StripeRoleCleanupAdapter,
  type StripeRoleCleanupStatus,
} from './stripe-role-cleanup.js';
export type { StripeEntitlementFact } from './stripe-entitlements.js';

export interface StripePriceTier {
  price_id: string;
  tier_id: string;
}
export interface StripeDiscordHint {
  id: string;
  username: string;
  tier: string;
  observed_at: string;
}
interface StoredHint extends StripeDiscordHint {
  source_event: string;
}
interface CustomerLink {
  customer_id: string;
  discord_user_id: string;
  username: string;
}
interface CheckoutCache {
  subscription_id: string;
  checked_at: number;
  candidates: StripeIdentityCandidate[];
}
interface StripeState {
  version: 1;
  revision: string;
  generation: string;
  guild_id: string;
  api_key: string;
  sync_enabled: boolean;
  last_sync: string | null;
  last_error: string | null;
  snapshot: StripeSnapshot | null;
  links: CustomerLink[];
  excluded_customers?: string[];
  price_tiers: StripePriceTier[];
  hints: StoredHint[];
  hint_receipts: string[];
  checkout_cache: CheckoutCache[];
  verification_cursor?: string;
  verification?: BillingVerification;
  billing_evidence?: {
    authority: string;
    owners: Array<[string, StripeOwnerEvidence]>;
  };
  price_cutovers?: Array<{
    price_id: string;
    owners: Array<{ id: string; prior_slots: number; scope: string }>;
  }>;
  price_reduction_review_required?: boolean;
}
interface BillingVerification {
  owners_checked: number;
  owners_waiting: number;
  failed_owners?: number;
  oversized_owners: number;
  invoice_reads: number;
  verification_ms: number;
  action_ms: number;
}
export interface StripeIntegrationStatus {
  configured: boolean;
  mode: 'live' | 'test' | null;
  review_only: boolean;
  automation_enabled: boolean;
  automation_enabled_at: string | null;
  automation_error: string | null;
  automation_review_count: number;
  revision: string;
  running: boolean;
  sync_enabled: boolean;
  last_sync: string | null;
  last_error: string | null;
  subscription_count: number;
  linked_customer_count: number;
  price_tiers: StripePriceTier[];
  hints: StripeDiscordHint[];
  role_cleanup: StripeRoleCleanupStatus;
  verification: BillingVerification | null;
}
export interface StripeSubscriptionReview {
  subscription_id: string;
  customer_id: string;
  customer_name: string | null;
  customer_email: string | null;
  status: string;
  collection_method: 'charge_automatically' | 'send_invoice';
  pause_collection: boolean;
  cancel_at_period_end: boolean;
  current_period_end: string | null;
  prices: Array<{ id: string; product_id: string | null; name: string | null }>;
  proposed_discord_id: string | null;
  identity_source: string | null;
  linked_discord_id: string | null;
  linked_discord_username: string | null;
  tier_id: string | null;
}
export interface StripeIntegrationConfiguration {
  api_key?: string;
  sync_enabled: boolean;
  expected_revision: string;
  price_tiers?: StripePriceTier[];
  automation_enabled?: boolean;
  role_cleanup_enabled?: boolean;
  role_cleanup_role_ids?: string[];
}
export interface StripePriceTierImpact {
  revision: string;
  mappings: Array<{
    price_id: string;
    previous_tier_id: string | null;
    tier_id: string | null;
    account_limit: number | null;
  }>;
  affected: Array<{ discord_user_id: string; price_ids: string[] }>;
}
type BillingClient = Pick<StripeClient, 'mode' | 'snapshot' | 'checkoutIdentityCandidates'> &
  Partial<Pick<StripeClient, 'paidPeriod' | 'customerSubscriptions'>>;

/** Private, short-lived server evidence. This is never accepted from a browser
 * or persisted as a substitute for a membership decision. */
export interface StripeMigrationMembershipProof {
  readonly token: string;
  readonly owner_id: string;
  readonly tier_id: string;
  readonly tier_name: string;
  readonly account_limit: number;
  readonly observed_at: string;
  readonly expires_at: string;
  readonly paid_through: string;
  readonly context: string;
  readonly draft?: StripeMigrationDraft;
  readonly draft_hash?: string;
}
export interface StripeMigrationDraft {
  customer_ids: string[];
  price_tiers: StripePriceTier[];
}
export interface StripeMigrationChanges {
  customer_links: Array<{ customer_id: string; name: string | null; email: string | null }>;
  price_mappings: Array<{
    price_id: string;
    price_name: string | null;
    tier_id: string;
    tier_name: string;
  }>;
}
export interface StripeMigrationCustomers {
  customers: Array<{
    id: string;
    name: string | null;
    email: string | null;
    linked_discord_id: string | null;
    linked_username: string | null;
    suggested: boolean;
    /** Cached Stripe observations for disambiguation, never proof of paid access. */
    subscription_count: number;
    subscription_statuses: string[];
    prices: Array<{ price_id: string; name: string | null; tier_id: string | null }>;
  }>;
  tiers: Array<{ id: string; name: string; account_limit: number }>;
  next_cursor: string | null;
  last_sync: string | null;
  available: boolean;
  message: string;
}
export interface StripeMigrationMembershipReview {
  status: 'verified' | 'inactive' | 'unlinked' | 'unavailable';
  tier_id?: string;
  tier_name?: string;
  account_limit?: number;
  message: string;
  proof?: StripeMigrationMembershipProof;
  changes?: StripeMigrationChanges;
}
export interface StripeIntegrationOptions {
  listDiscordMembers?: () => Promise<IdentityDiscordMember[]>;
  clientFactory?: (key: string) => BillingClient;
  resolveDiscordMember?: (id: string) => Promise<{ id?: string; username: string }>;
  now?: () => number;
  onEntitlement?: (fact: StripeEntitlementFact) => Promise<void | 'deferred'>;
  roleCleanup?: StripeRoleCleanupAdapter;
}

function validSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) < 2n ** 64n;
}
const stripeCustomer = /^cus_[A-Za-z0-9]{1,240}$/;
const stripePrice = /^price_[A-Za-z0-9]{1,240}$/;
const checkoutTtl = 24 * 60 * 60 * 1000;
const maxHints = 500;
const maxCheckoutLookups = 100;
const maxVerificationOwners = 25;
const maxVerificationInvoiceReads = 100;
const migrationReviewTtl = 60_000;
const maxMigrationReviews = 128;
const maxMigrationOwners = 4;
const maxMigrationCustomers = 20;
const maxMigrationSubscriptions = 100;
const migrationReviewTimeout = 20_000;
const migrationDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** A caller may abandon a shared read without canceling other reviewers. */
function waitForMigrationReview<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  const canceled = () => new ServiceError('Membership review was canceled.');
  if (signal.aborted) return Promise.reject(canceled());
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(canceled());
    signal.addEventListener('abort', aborted, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

function cleanText(value: unknown, maximum: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}
function blankState(guild: string, key = ''): StripeState {
  return {
    version: 1,
    revision: randomUUID(),
    generation: randomUUID(),
    guild_id: guild,
    api_key: key,
    sync_enabled: false,
    last_sync: null,
    last_error: null,
    snapshot: null,
    links: [],
    price_tiers: [],
    price_reduction_review_required: false,
    hints: [],
    hint_receipts: [],
    checkout_cache: [],
  };
}

/** Read-only billing observations and explicitly reviewed identity links, with
 * separately enabled invoice-backed media events and removal-only Discord cleanup. */
export class StripeIntegration {
  private readonly entitlements: StripeEntitlements;
  private readonly roleCleanup: StripeRoleCleanup;
  private state: StripeState;
  private task: Promise<StripeIntegrationStatus> | null = null;
  private controller: AbortController | null = null;
  private stopped = false;
  private validatingBilling = false;
  private readonly clientFactory: (key: string) => BillingClient;
  private readonly now: () => number;
  private readonly migrationReviews = new Map<
    string,
    {
      expires: number;
      review: StripeMigrationMembershipReview;
      subscriptions?: StripeSnapshot['subscriptions'];
    }
  >();
  private migrationInventory: {
    revision: string;
    context: string;
    snapshot: StripeSnapshot;
    observed_at: string;
  } | null = null;
  private migrationInventoryTask: Promise<{
    available: boolean;
    message: string;
    last_sync: string | null;
  }> | null = null;
  private migrationInventoryController: AbortController | null = null;
  private readonly migrationReviewTasks = new Map<
    string,
    Promise<StripeMigrationMembershipReview>
  >();
  private readonly migrationReviewControllers = new Set<AbortController>();
  private migrationReviewActive = 0;
  private readonly migrationReviewWaiters: Array<() => void> = [];
  constructor(
    readonly store: Store,
    readonly options: StripeIntegrationOptions = {},
  ) {
    this.clientFactory = options.clientFactory ?? ((key) => new StripeClient(key));
    this.now = options.now ?? Date.now;
    this.entitlements = new StripeEntitlements(store, this.now);
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS stripe_integration_state (id INTEGER PRIMARY KEY CHECK(id=1), encrypted BLOB NOT NULL)',
    );
    const record = store.db
      .prepare('SELECT encrypted FROM stripe_integration_state WHERE id=1')
      .get();
    this.state = record
      ? store.decrypt<StripeState>(record.encrypted as Uint8Array)
      : blankState(this.guild());
    if (
      this.state.version !== 1 ||
      !cleanText(this.state.revision, 128) ||
      !cleanText(this.state.generation, 128)
    )
      throw new ServiceError(
        'The saved Stripe connection could not be read. Restore a valid Jellyport backup.',
      );
    const legacyGuard = this.state.price_reduction_review_required === undefined;
    if (legacyGuard) this.state.price_reduction_review_required = this.state.price_tiers.length > 0;
    this.scope();
    if (!record || legacyGuard) this.persist();
    this.roleCleanup = new StripeRoleCleanup(
      store,
      options.roleCleanup,
      () => stripeAuthority(this.state.links, this.state.price_tiers, store),
      this.now,
    );
  }
  private guild(): string {
    return this.store.settings().discord_guild_id ?? '';
  }
  private persist(): void {
    this.store.db
      .prepare('INSERT OR REPLACE INTO stripe_integration_state (id,encrypted) VALUES (1,?)')
      .run(this.store.encrypt(this.state));
  }
  /** Changing Discord servers invalidates reviewed ownership and disables polling. */
  private scope(): void {
    if (this.state.guild_id === this.guild()) return;
    this.controller?.abort();
    this.roleCleanup?.configure(false, this.state.generation, []);
    this.state = blankState(this.guild(), this.state.api_key);
    this.persist();
  }
  private checkRevision(revision: string): void {
    this.scope();
    if (this.stopped) throw new ServiceError('The Stripe connection is stopping.');
    if (revision !== this.state.revision)
      throw new ServiceError('The Stripe connection changed. Refresh and review before retrying.');
  }
  status(): StripeIntegrationStatus {
    this.scope();
    const s = this.state;
    return {
      configured: Boolean(s.api_key),
      mode: s.api_key ? (s.api_key.startsWith('rk_live_') ? 'live' : 'test') : null,
      review_only:
        !this.entitlements.enabled(s.generation) && !this.roleCleanup.enabled(s.generation),
      ...this.entitlements.status(s.generation),
      revision: s.revision,
      running: this.task !== null,
      sync_enabled: s.sync_enabled,
      last_sync: s.last_sync,
      last_error: s.last_error,
      subscription_count: s.snapshot?.subscriptions.length ?? 0,
      linked_customer_count: s.links.length,
      price_tiers: structuredClone(s.price_tiers),
      hints: s.hints.map(({ source_event: _source, ...hint }) => ({ ...hint })),
      role_cleanup: this.roleCleanup.status(s.generation),
      verification: s.verification ?? null,
    };
  }
  toJSON(): StripeIntegrationStatus {
    return this.status();
  }
  async disconnect(input: { expected_revision: string }): Promise<StripeIntegrationStatus> {
    this.checkRevision(input.expected_revision);
    this.controller?.abort();
    this.entitlements.configure(false, this.state.generation, null, null);
    this.roleCleanup.configure(false, this.state.generation, []);
    this.state = blankState(this.guild());
    this.persist();
    await this.task?.catch(() => {});
    return this.status();
  }
  private validatePriceTiers(priceTiers: StripePriceTier[]) {
    const tiers = this.store.settings().membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
    if (
      !Array.isArray(priceTiers) ||
      priceTiers.length > 100 ||
      new Set(priceTiers.map((entry) => entry?.price_id)).size !== priceTiers.length ||
      priceTiers.some(
        (entry) =>
          !entry ||
          Object.keys(entry).sort().join(',') !== 'price_id,tier_id' ||
          !stripePrice.test(entry.price_id) ||
          !tiers.some((tier) => tier.id === entry.tier_id),
      )
    )
      throw new ServiceError(
        'Map each Stripe price once to a configured Jellyport membership tier.',
      );
    return tiers;
  }
  priceTierImpact(expectedRevision: string, priceTiers: StripePriceTier[]): StripePriceTierImpact {
    this.checkRevision(expectedRevision);
    const tiers = this.validatePriceTiers(priceTiers);
    const previous = new Map(
      this.state.price_tiers.map(({ price_id, tier_id }) => [price_id, tier_id]),
    );
    const next = new Map(priceTiers.map(({ price_id, tier_id }) => [price_id, tier_id]));
    const changed = new Set(
      [...previous.keys(), ...next.keys()]
        .filter((price) => previous.get(price) !== next.get(price))
        .sort(),
    );
    const mappings = [...changed].map((price_id) => ({
      price_id,
      previous_tier_id: previous.get(price_id) ?? null,
      tier_id: next.get(price_id) ?? null,
      account_limit: tiers.find(({ id }) => id === next.get(price_id))?.account_limit ?? null,
    }));
    const affected: StripePriceTierImpact['affected'] = [];
    if (changed.size && this.state.links.length && this.state.api_key.startsWith('rk_live_')) {
      const time = this.now(),
        observed = Date.parse(this.state.last_sync ?? '');
      if (
        this.task ||
        this.state.last_error ||
        !this.state.snapshot ||
        this.state.snapshot.mode !== 'live' ||
        !Number.isFinite(observed) ||
        observed > time ||
        time - observed > checkoutTtl
      )
        throw new ServiceError(
          'Refresh Stripe billing successfully before reviewing price changes.',
        );
      for (const [discord_user_id, group] of stripeBillingInventory(
        this.state.snapshot,
        this.state.links,
      )) {
        if (!group.complete)
          throw new ServiceError(
            'Stripe billing inventory is incomplete for an approved household. Review the customer links before changing prices.',
          );
        const price_ids = [
          ...new Set(
            group.subscriptions.flatMap((subscription) =>
              subscription.items.map((item) => item.price_id).filter((id) => changed.has(id)),
            ),
          ),
        ].sort();
        if (price_ids.length) affected.push({ discord_user_id, price_ids });
      }
      affected.sort((a, b) => a.discord_user_id.localeCompare(b.discord_user_id));
    }
    return { revision: expectedRevision, mappings, affected };
  }
  private priceReductionScope(
    owner: string,
    tier_id: string,
    limit: number,
    affectedTargets: MembershipAccessTarget[],
    customerIds?: string[],
  ): string {
    const settings = this.store.settings();
    const auth = this.store.authState();
    return migrationDigest([
      discordAuthority(settings),
      settings.new_subscriber_source,
      this.store.relationshipUrl('emby', settings),
      this.store.relationshipUrl('jellyfin', settings),
      auth?.kind === 'configured' ? auth.serverId : null,
      tier_id,
      limit,
      customerIds ??
        this.state.links
          .filter(({ discord_user_id }) => discord_user_id === owner)
          .map(({ customer_id }) => customer_id)
          .sort(),
      affectedTargets,
    ]);
  }
  private priceReviewState(
    impact: StripePriceTierImpact,
  ): Pick<StripeState, 'price_cutovers' | 'price_reduction_review_required'> {
    if (
      !this.state.price_reduction_review_required &&
      !this.state.price_tiers.length &&
      !this.state.links.length
    )
      return {};
    const records = new Map(
      impact.mappings.flatMap(({ price_id, account_limit, tier_id }) =>
        account_limit !== null && tier_id
          ? ([
              [
                price_id,
                {
                  price_id,
                  account_limit,
                  tier_id,
                  owners: [] as NonNullable<StripeState['price_cutovers']>[number]['owners'],
                },
              ],
            ] as const)
          : [],
      ),
    );
    const memberships = new Memberships(this.store);
    const ownerships = new MediaOwnerships(this.store);
    const settings = this.store.settings();
    const customers = new Map<string, string[]>();
    for (const { discord_user_id, customer_id } of this.state.links) {
      const ids = customers.get(discord_user_id) ?? [];
      ids.push(customer_id);
      customers.set(discord_user_id, ids);
    }
    for (const { discord_user_id: id, price_ids } of impact.affected) {
      const prior_slots = memberships.get(id, settings)?.account_limit ?? 1;
      const customerIds = customers.get(id)?.sort();
      const accounts = membershipAccessTargets(
        this.store.linksForMember(id),
        ownerships.forOwner(id, settings),
      );
      for (const price of price_ids) {
        const entry = records.get(price);
        if (!entry) continue;
        entry.owners.push({
          id,
          prior_slots,
          scope: this.priceReductionScope(
            id,
            entry.tier_id,
            entry.account_limit,
            accounts.filter(([slot]) => slot > entry.account_limit),
            customerIds,
          ),
        });
      }
    }
    return {
      price_cutovers: [...records.values()].map(({ price_id, owners }) => ({ price_id, owners })),
      price_reduction_review_required: true,
    };
  }
  async configure(
    input: StripeIntegrationConfiguration,
    approvePriceImpact?: (impact: StripePriceTierImpact) => void,
  ): Promise<StripeIntegrationStatus> {
    this.checkRevision(input.expected_revision);
    if (typeof input.sync_enabled !== 'boolean')
      throw new ServiceError('Choose whether automatic Stripe syncing is enabled.');
    if (input.automation_enabled !== undefined && typeof input.automation_enabled !== 'boolean')
      throw new ServiceError('Choose whether verified Stripe membership automation is enabled.');
    if (input.role_cleanup_enabled !== undefined && typeof input.role_cleanup_enabled !== 'boolean')
      throw new ServiceError('Choose whether Stripe-backed subscriber role cleanup is enabled.');
    if (
      input.role_cleanup_role_ids !== undefined &&
      !validCleanupRoles(input.role_cleanup_role_ids)
    )
      throw new ServiceError('Select up to 20 distinct Discord subscriber or tier roles.');
    if (input.role_cleanup_enabled && !input.sync_enabled)
      throw new ServiceError(
        'Enable automatic Stripe sync before enabling subscriber role cleanup.',
      );
    if (
      input.api_key !== undefined &&
      (typeof input.api_key !== 'string' ||
        (input.api_key !== '' && !/^rk_(?:live|test)_[A-Za-z0-9]{8,256}$/.test(input.api_key)))
    )
      throw new ServiceError('Use a Stripe restricted key beginning with rk_live_ or rk_test_.');
    const key = input.api_key || this.state.api_key;
    if (input.sync_enabled && !key)
      throw new ServiceError('Save a restricted Stripe key before enabling automatic sync.');
    const priceTiers = input.price_tiers ?? this.state.price_tiers;
    this.validatePriceTiers(priceTiers);
    const keyChanged = key !== this.state.api_key;
    if (keyChanged && input.automation_enabled)
      throw new ServiceError(
        'Save and sync the replacement key before enabling billing automation.',
      );
    if (keyChanged && input.role_cleanup_enabled)
      throw new ServiceError(
        'Save and sync the replacement key before enabling subscriber role cleanup.',
      );
    const previousCleanup = this.roleCleanup.status(this.state.generation);
    const cleanupEnabled =
      !keyChanged && input.sync_enabled && (input.role_cleanup_enabled ?? previousCleanup.enabled);
    const cleanupRoles = input.role_cleanup_role_ids ?? previousCleanup.role_ids;
    if (cleanupEnabled) {
      const settings = this.store.settings(),
        last = Date.parse(this.state.last_sync ?? '');
      if (
        !settings.discord_enabled ||
        settings.new_subscriber_source !== 'stripe' ||
        !validSnowflake(this.guild())
      )
        throw new ServiceError(
          'Select Stripe as the subscription source and connect Discord before enabling subscriber role cleanup. MEE6 can continue assigning roles.',
        );
      if (
        !this.options.roleCleanup ||
        !cleanupRoles.length ||
        !key.startsWith('rk_live_') ||
        this.state.snapshot?.mode !== 'live' ||
        !Number.isFinite(last) ||
        this.now() < last ||
        this.now() - last > 30 * 60_000 ||
        this.state.last_error
      )
        throw new ServiceError(
          'Sync a live Stripe connection successfully and select subscriber roles before enabling role cleanup.',
        );
      if (
        !previousCleanup.enabled ||
        JSON.stringify(previousCleanup.role_ids) !== JSON.stringify(cleanupRoles)
      ) {
        const context = this.options.roleCleanup.context();
        const client = this.clientFactory(key);
        const probe = this.state.snapshot.subscriptions[0];
        if (client.mode !== 'live' || !client.paidPeriod || !probe)
          throw new ServiceError(
            'Sync a live Stripe subscription with Invoices Read permission before enabling role cleanup.',
          );
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        timer.unref();
        try {
          const roles = await this.options.roleCleanup.listRoles();
          this.checkRevision(input.expected_revision);
          if (
            context !== this.options.roleCleanup.context() ||
            !roles.can_manage_roles ||
            cleanupRoles.some(
              (id) => !roles.roles.some((role) => role.id === id && role.manageable),
            )
          )
            throw new ServiceError(
              'The Discord bot must be able to manage every selected cleanup role. Review its permissions and role order.',
            );
          await client.paidPeriod(probe.id, controller.signal);
          this.checkRevision(input.expected_revision);
          if (controller.signal.aborted || context !== this.options.roleCleanup.context())
            throw new ServiceError(
              'Role cleanup configuration changed before invoice access could be verified.',
            );
        } catch (error) {
          if (error instanceof ServiceError) throw error;
          throw new ServiceError(
            'Invoice access could not be verified. Grant the restricted Stripe key Invoices Read permission and retry.',
          );
        } finally {
          clearTimeout(timer);
        }
      }
    }
    const impact = keyChanged
      ? undefined
      : this.priceTierImpact(input.expected_revision, priceTiers);
    if (impact?.affected.length) {
      if (!approvePriceImpact)
        throw new ServiceError(
          'Review the affected households and exact account slots before saving Stripe price changes.',
        );
      approvePriceImpact(impact);
    }
    const approved = impact?.mappings.length ? this.priceReviewState(impact) : undefined;
    this.entitlements.configure(
      keyChanged
        ? false
        : (input.automation_enabled ?? this.entitlements.enabled(this.state.generation)),
      this.state.generation,
      this.state.snapshot,
      this.state.last_sync,
    );
    this.controller?.abort();
    this.roleCleanup.invalidateProof(
      'Stripe configuration changed. A new verified billing sync is required.',
    );
    if (keyChanged) this.state = blankState(this.guild(), key);
    if (approved) Object.assign(this.state, approved);
    this.state.sync_enabled = input.sync_enabled;
    // Existing mappings never silently cross a replacement key/account boundary.
    this.state.price_tiers = keyChanged ? [] : structuredClone(priceTiers);
    this.roleCleanup.configure(cleanupEnabled, this.state.generation, cleanupRoles);
    this.state.revision = randomUUID();
    this.persist();
    await this.task?.catch(() => {});
    return this.status();
  }
  subscriptions(): StripeSubscriptionReview[] {
    this.scope();
    const snapshot = this.state.snapshot;
    if (!snapshot) return [];
    return snapshot.subscriptions.map((subscription) => {
      const link = this.state.links.find((item) => item.customer_id === subscription.customer_id);
      const candidates = subscription.identity_candidates.filter(
        (item) =>
          validSnowflake(item.discord_user_id) &&
          (!item.guild_id || item.guild_id === this.guild()),
      );
      const ids = new Set(candidates.map((candidate) => candidate.discord_user_id));
      const proposed = ids.size === 1 ? [...ids][0]! : null;
      const hint =
        !proposed && ids.size === 0 && subscription.customer_name
          ? this.state.hints.filter(
              (item) => item.username.toLowerCase() === subscription.customer_name!.toLowerCase(),
            )
          : [];
      const hintedIds = new Set(hint.map((item) => item.id));
      const mapped = subscription.items.map(
        (item) => this.state.price_tiers.find((entry) => entry.price_id === item.price_id)?.tier_id,
      );
      const tierIds = new Set(mapped.filter((id): id is string => Boolean(id)));
      const ends = subscription.items.map((item) => item.current_period_end);
      const end =
        ends.length > 0 &&
        ends.every(
          (value) =>
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0 &&
            value <= 8_640_000_000_000,
        ) &&
        new Set(ends).size === 1
          ? ends[0]!
          : null;
      return {
        subscription_id: subscription.id,
        customer_id: subscription.customer_id,
        customer_name: subscription.customer_name ?? null,
        customer_email: subscription.customer_email ?? null,
        status: subscription.status,
        collection_method: subscription.collection_method,
        pause_collection: subscription.pause_collection,
        cancel_at_period_end: subscription.cancel_at_period_end,
        current_period_end: end !== null ? new Date(end * 1000).toISOString() : null,
        prices: subscription.items.map((item) => ({
          id: item.price_id,
          product_id: item.product_id ?? null,
          name:
            snapshot.products.find((product) => product.id === item.product_id)?.name ??
            item.price_nickname ??
            null,
        })),
        proposed_discord_id: proposed ?? (hintedIds.size === 1 ? [...hintedIds][0]! : null),
        identity_source:
          ids.size > 1
            ? 'Conflicting Stripe identity fields; review required'
            : proposed
              ? 'Stripe identity field; administrator approval required'
              : hintedIds.size === 1
                ? 'MEE6 username hint; unverified'
                : null,
        linked_discord_id: link?.discord_user_id ?? null,
        linked_discord_username: link?.username ?? null,
        tier_id:
          mapped.length > 0 && mapped.every(Boolean) && tierIds.size === 1
            ? [...tierIds][0]!
            : null,
      };
    });
  }
  approvedCustomerOwners(): Array<{ discord_user_id: string; username: string }> {
    this.scope();
    return this.state.links.map(({ discord_user_id, username }) => ({ discord_user_id, username }));
  }
  householdEvidence(discordId: string) {
    this.scope();
    const { links, snapshot, last_sync: lastSync, price_tiers: priceTiers } = this.state;
    const approved = links.filter((link) => link.discord_user_id === discordId);
    const customers = new Set(approved.map((link) => link.customer_id));
    const tiers = new Map(priceTiers.map(({ price_id, tier_id }) => [price_id, tier_id]));
    const subscriptions = [];
    const covered = new Set<string>();
    for (const subscription of customers.size ? (snapshot?.subscriptions ?? []) : []) {
      if (!customers.has(subscription.customer_id)) continue;
      covered.add(subscription.customer_id);
      if (subscriptions.length >= 50) continue;
      const tierIds = new Set(subscription.items.map((item) => tiers.get(item.price_id)));
      subscriptions.push({
        id: subscription.id,
        status: subscription.status,
        tier_id: tierIds.size === 1 ? ([...tierIds][0] ?? null) : null,
        cancel_at_period_end: subscription.cancel_at_period_end,
        paused: subscription.pause_collection,
      });
    }
    const time = this.now();
    const cached = this.state.billing_evidence;
    const proof =
      cached?.authority === stripeAuthority(links, priceTiers, this.store) &&
      this.store.settings().new_subscriber_source === 'stripe' &&
      !this.state.last_error &&
      !this.validatingBilling
        ? cached.owners.find(([owner]) => owner === discordId)?.[1]
        : undefined;
    let invoice: { paid_through: string; observed_at: string; tier_id: string } | null = null;
    if (snapshot?.mode === 'live' && proof && freshStripeInvoice(proof.observed_at, time)) {
      const group = stripeBillingInventory(snapshot, approved).get(discordId);
      if (group?.complete && stripeOwnerInventoryDigest(group) === proof.inventory) {
        const [current] = stripeBillingDecisions(
          { ...snapshot, subscriptions: group.subscriptions },
          approved,
          priceTiers,
          new Map(proof.periods.map((period) => [period.subscription_id, period])),
          time,
        );
        if (current?.action === 'subscribe')
          invoice = {
            paid_through: new Date(current.period.end * 1000).toISOString(),
            observed_at: new Date(proof.observed_at).toISOString(),
            tier_id: current.tier,
          };
      }
    }
    return {
      username: approved[0]?.username ?? null,
      customer_count: customers.size,
      last_sync: lastSync,
      complete: customers.size > 0 && covered.size === customers.size,
      subscriptions,
      invoice,
    };
  }
  private migrationContext(): string {
    this.scope();
    const settings = this.store.settings(),
      auth = this.store.authState();
    return migrationDigest([
      this.state.generation,
      this.state.revision,
      this.state.guild_id,
      stripeAuthority(this.state.links, this.state.price_tiers, this.store),
      settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS,
      settings.new_subscriber_source,
      settings.discord_enabled,
      settings.emby_url,
      settings.jellyfin_url,
      auth?.kind === 'configured' ? auth.serverId : null,
    ]);
  }
  private migrationCustomerInventory() {
    const context = this.migrationContext();
    const privateInventory =
      this.migrationInventory?.context === context ? this.migrationInventory : null;
    const snapshot = privateInventory?.snapshot ?? this.state.snapshot;
    const observed = privateInventory?.observed_at ?? this.state.last_sync;
    const time = Date.parse(observed ?? '');
    return {
      snapshot,
      observed,
      revision: privateInventory?.revision ?? this.state.revision,
      available:
        !!snapshot &&
        snapshot.mode === 'live' &&
        Number.isFinite(time) &&
        this.now() >= time &&
        this.now() - time <= checkoutTtl,
    };
  }
  /** Local discovery only. Suggestions never establish customer ownership. */
  searchMigrationCustomers(ownerId: string, query = '', cursor?: string): StripeMigrationCustomers {
    if (!validSnowflake(ownerId) || typeof query !== 'string' || query.length > 200)
      throw new ServiceError('Select a Discord owner and a search of at most 200 characters.');
    const inventory = this.migrationCustomerInventory();
    const result: StripeMigrationCustomers = {
      customers: [],
      tiers: (this.store.settings().membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).map(
        ({ id, name, account_limit }) => ({ id, name, account_limit }),
      ),
      next_cursor: null,
      last_sync: inventory.observed,
      available: inventory.available && !this.stopped,
      message: inventory.available
        ? 'Choose the Stripe customer whose subscription belongs to this Discord owner. Customers with only canceled or expired subscriptions are hidden. Suggestions require your approval.'
        : 'Refresh the billing customer list here before choosing a customer.',
    };
    if (!result.available || !inventory.snapshot) return result;
    const snapshot = inventory.snapshot,
      search = query.trim().toLowerCase();
    const links = new Map(this.state.links.map((entry) => [entry.customer_id, entry]));
    const prices = new Map(this.state.price_tiers.map((entry) => [entry.price_id, entry.tier_id]));
    const products = new Map(snapshot.products.map((entry) => [entry.id, entry.name]));
    const grouped = new Map<string, StripeMigrationCustomers['customers'][number]>();
    const statuses = new Map<string, Set<string>>();
    for (const subscription of snapshot.subscriptions) {
      const link = links.get(subscription.customer_id);
      let customer = grouped.get(subscription.customer_id);
      if (!customer) {
        customer = {
          id: subscription.customer_id,
          name: subscription.customer_name ?? null,
          email: subscription.customer_email ?? null,
          linked_discord_id: link?.discord_user_id ?? null,
          linked_username: link?.username ?? null,
          suggested: false,
          subscription_count: 0,
          subscription_statuses: [],
          prices: [],
        };
        grouped.set(customer.id, customer);
        statuses.set(customer.id, new Set());
      }
      customer.subscription_count++;
      statuses.get(customer.id)!.add(subscription.status);
      customer.suggested ||= subscription.identity_candidates.some(
        (candidate) =>
          candidate.discord_user_id === ownerId &&
          (!candidate.guild_id || candidate.guild_id === this.guild()),
      );
      for (const item of subscription.items)
        if (!customer.prices.some((price) => price.price_id === item.price_id))
          customer.prices.push({
            price_id: item.price_id,
            name: products.get(item.product_id) ?? item.price_nickname ?? null,
            tier_id: prices.get(item.price_id) ?? null,
          });
    }
    const rows = [...grouped.values()]
      .map((customer) => ({
        ...customer,
        subscription_statuses: [...statuses.get(customer.id)!].sort(),
      }))
      // Hide ended-only choices, retaining all history and price evidence for
      // mixed customers and for the independent live membership verification.
      .filter((customer) =>
        customer.subscription_statuses.some(
          (status) => status !== 'canceled' && status !== 'incomplete_expired',
        ),
      )
      .filter(
        (customer) =>
          !search ||
          [customer.id, customer.name, customer.email].some((value) =>
            value?.toLowerCase().includes(search),
          ),
      )
      .sort(
        (a, b) =>
          Number(b.suggested) - Number(a.suggested) ||
          (a.name ?? a.email ?? a.id).localeCompare(b.name ?? b.email ?? b.id) ||
          a.id.localeCompare(b.id),
      );
    const fingerprint = migrationDigest([
      this.migrationContext(),
      inventory.revision,
      inventory.observed,
      ownerId,
      search,
    ]);
    let offset = 0;
    if (cursor) {
      const [context, value, extra] = cursor.split(':');
      if (context !== fingerprint || extra || !/^(0|[1-9][0-9]{0,5})$/.test(value ?? ''))
        throw new ServiceError('The customer search changed. Search again from the first page.');
      offset = Number(value);
      if (offset > rows.length)
        throw new ServiceError('The customer search changed. Search again.');
    }
    result.customers = rows.slice(offset, offset + 25);
    if (offset + 25 < rows.length) result.next_cursor = `${fingerprint}:${offset + 25}`;
    return result;
  }
  /** Explicit inventory refresh for the migration wizard. It keeps observations
   * private until acceptance and does not invoke billing automation or syncing. */
  async refreshMigrationCustomers(
    signal?: AbortSignal,
  ): Promise<{ available: boolean; message: string; last_sync: string | null }> {
    if (signal?.aborted) throw new ServiceError('Membership review was canceled.');
    if (this.migrationInventoryTask)
      return structuredClone(await waitForMigrationReview(this.migrationInventoryTask, signal));
    const context = this.migrationContext();
    if (this.stopped || !this.state.api_key.startsWith('rk_live_') || this.task)
      return {
        available: false,
        message:
          'Connect live Stripe and wait for any current synchronization before refreshing customers.',
        last_sync: null,
      };
    const controller = new AbortController();
    this.migrationInventoryController = controller;
    const timer = setTimeout(() => controller.abort(), migrationReviewTimeout);
    timer.unref();
    const task = (async () => {
      try {
        const client = this.clientFactory(this.state.api_key);
        const snapshot = await waitForMigrationReview(
          client.snapshot(controller.signal),
          controller.signal,
        );
        if (
          this.stopped ||
          controller.signal.aborted ||
          context !== this.migrationContext() ||
          this.task ||
          client.mode !== 'live' ||
          snapshot.mode !== 'live' ||
          snapshot.subscriptions.length > 10_000
        )
          throw new ServiceError('Billing inventory changed during refresh.');
        const observed_at = new Date(this.now()).toISOString();
        this.migrationInventory = {
          revision: randomUUID(),
          context,
          snapshot: structuredClone(snapshot),
          observed_at,
        };
        return {
          available: true,
          message:
            'Customer list refreshed for this migration review. No links, accounts or automation settings were changed.',
          last_sync: observed_at,
        };
      } catch {
        return {
          available: false,
          message:
            'Customer list could not be refreshed. Check the Stripe connection and try again.',
          last_sync: null,
        };
      } finally {
        clearTimeout(timer);
        this.migrationInventoryController = null;
      }
    })().finally(() => {
      this.migrationInventoryTask = null;
    });
    this.migrationInventoryTask = task;
    return structuredClone(await waitForMigrationReview(task, signal));
  }
  private normalizeMigrationDraft(
    ownerId: string,
    draft?: StripeMigrationDraft,
  ): StripeMigrationDraft | undefined {
    if (!draft) return undefined;
    if (
      !Array.isArray(draft.customer_ids) ||
      draft.customer_ids.length > 20 ||
      !Array.isArray(draft.price_tiers) ||
      draft.price_tiers.length > 20 ||
      new Set(draft.customer_ids).size !== draft.customer_ids.length ||
      new Set(draft.price_tiers.map((entry) => entry?.price_id)).size !== draft.price_tiers.length
    )
      throw new ServiceError(
        'Review at most 20 distinct customers and price mappings for one owner.',
      );
    const inventory = this.migrationCustomerInventory();
    const tiers = this.store.settings().membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS;
    const customers = new Set([
      ...this.state.links
        .filter((link) => link.discord_user_id === ownerId)
        .map((link) => link.customer_id),
      ...draft.customer_ids,
    ]);
    for (const customer of draft.customer_ids) {
      const previous = this.state.links.find((link) => link.customer_id === customer);
      if (!stripeCustomer.test(customer) || (previous && previous.discord_user_id !== ownerId))
        throw new ServiceError(
          'This Stripe customer already belongs to a different Discord owner. Review the identity link before reassigning it.',
        );
      if (
        !inventory.available ||
        !inventory.snapshot?.subscriptions.some((row) => row.customer_id === customer)
      )
        throw new ServiceError(
          'Refresh the customer list in this review and select a saved Stripe customer.',
        );
    }
    for (const mapping of draft.price_tiers) {
      const previous = this.state.price_tiers.find((entry) => entry.price_id === mapping?.price_id);
      if (
        !mapping ||
        !stripePrice.test(mapping.price_id) ||
        !tiers.some((tier) => tier.id === mapping.tier_id) ||
        !inventory.snapshot?.subscriptions.some(
          (row) =>
            customers.has(row.customer_id) &&
            row.items.some((item) => item.price_id === mapping.price_id),
        )
      )
        throw new ServiceError(
          'Select a price from this customer’s subscriptions and an existing Jellyport tier.',
        );
      if (previous && previous.tier_id !== mapping.tier_id)
        throw new ServiceError(
          'This price already maps to a different tier. Review its global mapping before changing it.',
        );
    }
    const normalized = {
      customer_ids: draft.customer_ids
        .filter((customer) => !this.state.links.some((link) => link.customer_id === customer))
        .sort(),
      price_tiers: draft.price_tiers
        .filter(
          (mapping) => !this.state.price_tiers.some((entry) => entry.price_id === mapping.price_id),
        )
        .map(({ price_id, tier_id }) => ({ price_id, tier_id }))
        .sort((a, b) => a.price_id.localeCompare(b.price_id)),
    };
    if (!normalized.customer_ids.length && !normalized.price_tiers.length) return undefined;
    return normalized;
  }
  private acquireMigrationOwner(signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const canceled = () => {
        const index = this.migrationReviewWaiters.indexOf(grant);
        if (index !== -1) this.migrationReviewWaiters.splice(index, 1);
        reject(new ServiceError('Membership review was canceled.'));
      };
      const grant = () => {
        signal.removeEventListener('abort', canceled);
        if (signal.aborted || this.stopped) return canceled();
        this.migrationReviewActive++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.migrationReviewActive--;
          this.migrationReviewWaiters.shift()?.();
        });
      };
      if (signal.aborted || this.stopped) return canceled();
      if (this.migrationReviewActive < maxMigrationOwners) grant();
      else {
        signal.addEventListener('abort', canceled, { once: true });
        this.migrationReviewWaiters.push(grant);
      }
    });
  }
  /** Resolve only the selected owner's approved billing identities. An explicit
   * migration review may read Stripe while trusted messages remain the automatic
   * subscription source; this never applies events or provisions accounts. */
  async reviewMembership(
    ownerId: string,
    signal?: AbortSignal,
    draft?: StripeMigrationDraft,
  ): Promise<StripeMigrationMembershipReview> {
    if (signal?.aborted) throw new ServiceError('Membership review was canceled.');
    if (!validSnowflake(ownerId)) throw new ServiceError('Select a valid Discord member.');
    const context = this.migrationContext();
    const unavailable = (message: string): StripeMigrationMembershipReview => ({
      status: 'unavailable',
      message,
    });
    const settings = this.store.settings();
    if (
      this.stopped ||
      !settings.discord_enabled ||
      !validSnowflake(this.guild()) ||
      !this.state.api_key.startsWith('rk_live_')
    )
      return unavailable('Connect live Stripe to find this member’s paid tier.');
    if (this.task)
      return unavailable(
        'Wait for the current Stripe synchronization to finish, then refresh this membership.',
      );
    const normalizedDraft = this.normalizeMigrationDraft(ownerId, draft);
    const draftHash = normalizedDraft ? migrationDigest(normalizedDraft) : undefined;
    const key = `${context}:${ownerId}${draftHash ? `:${draftHash}` : ''}`,
      time = this.now();
    for (const [id, entry] of this.migrationReviews)
      if (entry.expires <= time) this.migrationReviews.delete(id);
    const cached = this.migrationReviews.get(key);
    if (cached) return structuredClone(cached.review);
    const existing = this.migrationReviewTasks.get(key);
    if (existing) return structuredClone(await waitForMigrationReview(existing, signal));
    if (this.migrationReviewTasks.size >= maxMigrationReviews)
      return unavailable('Membership reviews are busy. Try again shortly.');
    while (this.migrationReviews.size + this.migrationReviewTasks.size >= maxMigrationReviews) {
      const oldest = this.migrationReviews.keys().next().value;
      if (!oldest) break;
      this.migrationReviews.delete(oldest);
    }
    const links = structuredClone(
      this.state.links.filter((link) => link.discord_user_id === ownerId),
    );
    for (const customer of normalizedDraft?.customer_ids ?? [])
      links.push({ customer_id: customer, discord_user_id: ownerId, username: '' });
    const priceTiers = [...this.state.price_tiers, ...(normalizedDraft?.price_tiers ?? [])];
    if (!links.length)
      return {
        status: 'unlinked',
        message:
          'Approve this Discord member’s Stripe customer link to find their paid tier automatically.',
      };
    if (links.length > maxMigrationCustomers)
      return unavailable(
        'This member has too many linked billing identities for a migration review. Review their subscriptions first.',
      );
    const controller = new AbortController();
    this.migrationReviewControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), migrationReviewTimeout);
    timer.unref();
    const current = () => {
      if (
        controller.signal.aborted ||
        this.stopped ||
        this.task ||
        this.migrationContext() !== context
      )
        throw new ServiceError('The billing review changed or expired. Refresh this membership.');
    };
    let reviewedSubscriptions: StripeSnapshot['subscriptions'] | undefined;
    const run = async (): Promise<StripeMigrationMembershipReview> => {
      let release: (() => void) | undefined;
      let stage: 'customer subscriptions' | 'paid invoices' | 'billing evidence' =
        'billing evidence';
      try {
        release = await this.acquireMigrationOwner(controller.signal);
        current();
        const client = this.clientFactory(this.state.api_key);
        if (client.mode !== 'live' || !client.customerSubscriptions || !client.paidPeriod)
          return unavailable(
            'The Stripe connection cannot verify current subscriptions and paid invoices. Check its read permissions.',
          );
        const subscriptions: StripeSnapshot['subscriptions'] = [];
        const seen = new Set<string>();
        for (const link of links) {
          current();
          stage = 'customer subscriptions';
          const rows = await waitForMigrationReview(
            client.customerSubscriptions(link.customer_id, controller.signal),
            controller.signal,
          );
          current();
          if (
            !Array.isArray(rows) ||
            subscriptions.length + rows.length > maxMigrationSubscriptions
          )
            return unavailable(
              'This member’s subscription history exceeds the safe migration review limit. Review their billing first.',
            );
          for (const row of rows) {
            if (row.customer_id !== link.customer_id || seen.has(row.id))
              throw new ServiceError('Stripe returned conflicting customer subscriptions.');
            seen.add(row.id);
            subscriptions.push(row);
          }
        }
        if (
          normalizedDraft?.price_tiers.some(
            (mapping) =>
              !subscriptions.some((row) =>
                row.items.some((item) => item.price_id === mapping.price_id),
              ),
          )
        )
          throw new ServiceError(
            'A selected subscription price changed. Refresh the customer review.',
          );
        const periods = new Map<string, StripePaidPeriod | null>();
        for (const subscription of subscriptions) {
          current();
          stage = 'paid invoices';
          periods.set(
            subscription.id,
            await waitForMigrationReview(
              client.paidPeriod(subscription.id, controller.signal),
              controller.signal,
            ),
          );
        }
        current();
        stage = 'billing evidence';
        const decision = stripeBillingDecisions(
          {
            mode: 'live',
            subscriptions,
            products: [],
            completed_at: new Date(this.now()).toISOString(),
          },
          links,
          priceTiers,
          periods,
          this.now(),
        ).find((item) => item.owner === ownerId);
        if (!decision)
          return unavailable(
            'Stripe could not verify one active, paid, mapped tier for this member. Review their customer links, price mappings and invoices.',
          );
        if (decision.action === 'expire')
          return {
            status: 'inactive',
            message:
              'Stripe confirms this member’s paid subscription has ended. A late payment of an old invoice does not renew access.',
          };
        const tier = (this.store.settings().membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).find(
          (item) => item.id === decision.tier,
        );
        if (
          !tier ||
          !Number.isInteger(tier.account_limit) ||
          tier.account_limit < 1 ||
          tier.account_limit > 3
        )
          return unavailable(
            'The paid Stripe price needs a current Jellyport membership tier mapping.',
          );
        const observed = this.now(),
          paidThrough = decision.period.end * 1000;
        const proof: StripeMigrationMembershipProof = {
          token: randomUUID(),
          owner_id: ownerId,
          tier_id: tier.id,
          tier_name: tier.name,
          account_limit: tier.account_limit,
          observed_at: new Date(observed).toISOString(),
          expires_at: new Date(Math.min(observed + migrationReviewTtl, paidThrough)).toISOString(),
          paid_through: new Date(paidThrough).toISOString(),
          context,
          ...(normalizedDraft
            ? { draft: structuredClone(normalizedDraft), draft_hash: draftHash }
            : {}),
        };
        current();
        reviewedSubscriptions = structuredClone(subscriptions);
        const inventory = this.migrationCustomerInventory().snapshot;
        const changes: StripeMigrationChanges | undefined = normalizedDraft
          ? {
              customer_links: normalizedDraft.customer_ids.map((customer_id) => {
                const source = subscriptions.find((row) => row.customer_id === customer_id);
                return {
                  customer_id,
                  name: source?.customer_name ?? null,
                  email: source?.customer_email ?? null,
                };
              }),
              price_mappings: normalizedDraft.price_tiers.map(({ price_id, tier_id }) => {
                const item = subscriptions
                  .flatMap((row) => row.items)
                  .find((entry) => entry.price_id === price_id);
                return {
                  price_id,
                  tier_id,
                  price_name:
                    inventory?.products.find((product) => product.id === item?.product_id)?.name ??
                    item?.price_nickname ??
                    null,
                  tier_name: (settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).find(
                    (entry) => entry.id === tier_id,
                  )!.name,
                };
              }),
            }
          : undefined;
        return {
          status: 'verified',
          tier_id: tier.id,
          tier_name: tier.name,
          account_limit: tier.account_limit,
          message: `Verified ${tier.name} membership covers ${tier.account_limit} account${tier.account_limit === 1 ? '' : 's'}.`,
          proof,
          ...(changes ? { changes } : {}),
        };
      } catch (error) {
        if (error instanceof StripeClientError) {
          const safe = new StripeClientError(
            error.code,
            error.resource ?? (stage === 'paid invoices' ? 'invoices' : undefined),
          );
          return unavailable(
            safe.code === 'forbidden' && safe.resource === 'invoices'
              ? safe.message
              : `Stripe membership verification failed while reading ${stage}. ${safe.message}`,
          );
        }
        // Only messages produced by this review are eligible for display. Other
        // ServiceErrors and upstream exceptions can contain private information.
        if (
          error instanceof ServiceError &&
          [
            'The billing review changed or expired. Refresh this membership.',
            'Stripe returned conflicting customer subscriptions.',
            'A selected subscription price changed. Refresh the customer review.',
          ].includes(error.message)
        )
          return unavailable(error.message);
        return unavailable(
          controller.signal.aborted
            ? 'Stripe membership verification timed out. Try again after checking the connection.'
            : 'Stripe membership could not be verified. Check the connection and refresh this membership.',
        );
      } finally {
        release?.();
        clearTimeout(timer);
        this.migrationReviewControllers.delete(controller);
      }
    };
    const task = run()
      .then((review) => {
        this.migrationReviewTasks.delete(key);
        if (
          !this.stopped &&
          !controller.signal.aborted &&
          this.migrationContext() === context &&
          !this.task
        ) {
          const expires = review.proof ? Date.parse(review.proof.expires_at) : this.now() + 10_000;
          this.migrationReviews.set(key, {
            expires,
            review: structuredClone(review),
            ...(review.proof && reviewedSubscriptions
              ? { subscriptions: reviewedSubscriptions }
              : {}),
          });
        }
        return review;
      })
      .finally(() => this.migrationReviewTasks.delete(key));
    this.migrationReviewTasks.set(key, task);
    return structuredClone(await waitForMigrationReview(task, signal));
  }
  /** Exact cached proof and current local authority are checked synchronously in
   * the migration's final admission transaction; the caller cannot forge a tier. */
  assertMigrationMembership(proof: StripeMigrationMembershipProof): void {
    const context = this.migrationContext(),
      time = this.now();
    const cached = this.migrationReviews.get(
      `${context}:${proof.owner_id}${proof.draft_hash ? `:${proof.draft_hash}` : ''}`,
    );
    const observed = Date.parse(proof.observed_at),
      expires = Date.parse(proof.expires_at);
    if (
      this.stopped ||
      this.task ||
      !cached?.review.proof ||
      cached.expires <= time ||
      context !== proof.context ||
      migrationDigest(cached.review.proof) !== migrationDigest(proof) ||
      !Number.isFinite(observed) ||
      time < observed ||
      time - observed > migrationReviewTtl ||
      !Number.isFinite(expires) ||
      time >= expires ||
      time >= Date.parse(proof.paid_through)
    )
      throw new ServiceError(
        'The verified Stripe membership changed or expired. Refresh the migration review.',
      );
  }
  /** Stage additions for the queue's existing transaction. Until publication,
   * in-memory authority remains unchanged and failed queue writes roll back all
   * billing, ownership and membership decisions together. */
  prepareMigrationCommit(
    proofs: StripeMigrationMembershipProof[],
    names: Map<string, string>,
  ): { persistInTransaction: () => void; publishAfterCommit: () => void } {
    if (
      proofs.length > 100 ||
      new Set(proofs.map((proof) => proof.owner_id)).size !== proofs.length
    )
      throw new ServiceError('Review each Discord owner once before accepting billing links.');
    for (const proof of proofs) this.assertMigrationMembership(proof);
    const context = this.migrationContext(),
      next = structuredClone(this.state);
    let changed = false;
    for (const proof of proofs) {
      const draft = proof.draft;
      if (!draft) continue;
      const entry = this.migrationReviews.get(`${context}:${proof.owner_id}:${proof.draft_hash}`);
      const username = names.get(proof.owner_id);
      if (draft.customer_ids.length && !cleanText(username, 64))
        throw new ServiceError(
          'Verify this Discord owner again before approving the customer link.',
        );
      for (const customer_id of draft.customer_ids) {
        const existing = next.links.find((link) => link.customer_id === customer_id);
        if (existing && existing.discord_user_id !== proof.owner_id)
          throw new ServiceError(
            'One Stripe customer cannot be assigned to different Discord owners in this migration.',
          );
        if (existing) continue;
        const subscriptions = entry?.subscriptions?.filter(
          (row) => row.customer_id === customer_id,
        );
        if (!subscriptions?.length)
          throw new ServiceError(
            'The selected customer’s current subscription evidence is unavailable. Refresh the review.',
          );
        next.links.push({ customer_id, discord_user_id: proof.owner_id, username: username! });
        changed = true;
        // Add only newly selected customers absent from the durable inventory.
        // Retain its last_sync; a targeted read never claims global freshness.
        if (!next.snapshot?.subscriptions.some((row) => row.customer_id === customer_id)) {
          const inventory = this.migrationCustomerInventory().snapshot;
          next.snapshot ??= {
            mode: 'live',
            subscriptions: [],
            products: [],
            completed_at: inventory?.completed_at ?? proof.observed_at,
          };
          const ids = new Set(next.snapshot.subscriptions.map((row) => row.id));
          if (
            next.snapshot.subscriptions.length + subscriptions.length > 10_000 ||
            subscriptions.some((row) => ids.has(row.id))
          )
            throw new ServiceError(
              'The customer inventory cannot adopt these subscription identities safely. Refresh Stripe before retrying.',
            );
          next.snapshot.subscriptions.push(...structuredClone(subscriptions));
          const products = new Set(
            subscriptions.flatMap((row) => row.items.map((item) => item.product_id)),
          );
          for (const product of inventory?.products ?? [])
            if (
              products.has(product.id) &&
              !next.snapshot.products.some((entry) => entry.id === product.id)
            )
              next.snapshot.products.push(structuredClone(product));
        }
      }
      for (const mapping of draft.price_tiers) {
        const existing = next.price_tiers.find((entry) => entry.price_id === mapping.price_id);
        if (existing && existing.tier_id !== mapping.tier_id)
          throw new ServiceError(
            'The same Stripe price cannot map to different tiers in this migration.',
          );
        if (!existing) {
          next.price_tiers.push(structuredClone(mapping));
          changed = true;
        }
      }
    }
    if (next.price_tiers.length > 100 || next.links.length > 10_000)
      throw new ServiceError(
        'The reviewed billing links or price mappings exceed their safe storage limits.',
      );
    if (next.price_tiers.length !== this.state.price_tiers.length) {
      const impact = this.priceTierImpact(this.state.revision, next.price_tiers);
      if (impact.affected.length)
        throw new ServiceError(
          'This price affects an existing linked household. Review the affected slots in Settings → Stripe before approving the migration.',
        );
      Object.assign(next, this.priceReviewState(impact));
    }
    if (changed) next.revision = randomUUID();
    let persisted = false;
    return {
      persistInTransaction: () => {
        if (!this.store.db.isTransaction)
          throw new ServiceError(
            'Billing links must be saved with the accepted migration transaction.',
          );
        if (persisted || context !== this.migrationContext())
          throw new ServiceError(
            'The billing configuration changed. Refresh the migration review.',
          );
        for (const proof of proofs) this.assertMigrationMembership(proof);
        if (changed)
          this.store.db
            .prepare('INSERT OR REPLACE INTO stripe_integration_state (id,encrypted) VALUES (1,?)')
            .run(this.store.encrypt(next));
        persisted = true;
      },
      // The caller invokes this synchronously after queue commit, before its
      // scheduled worker microtask. Every fallible validation precedes commit.
      publishAfterCommit: () => {
        if (persisted && changed) this.state = next;
      },
    };
  }
  private async verifyBillingBatch(
    read: NonNullable<BillingClient['paidPeriod']>,
    snapshot: StripeSnapshot,
    signal: AbortSignal,
    assertCurrent: () => void,
  ) {
    const begin = performance.now();
    const groups = stripeBillingInventory(snapshot, this.state.links);
    const authority = stripeAuthority(this.state.links, this.state.price_tiers, this.store);
    const saved = this.state.billing_evidence;
    const previousEvidence = new Map(saved?.authority === authority ? saved.owners : []);
    const evidence = new Map<string, StripeOwnerEvidence>();
    const inventories = new Map<string, string>();
    const owners = [...groups.keys()].sort();
    for (const owner of owners) {
      const group = groups.get(owner)!;
      if (!group.complete) continue;
      const inventory = stripeOwnerInventoryDigest(group);
      inventories.set(owner, inventory);
      const record = previousEvidence.get(owner);
      if (record?.inventory === inventory && freshStripeInvoice(record.observed_at, this.now()))
        evidence.set(owner, record);
    }
    const previous = this.state.verification_cursor;
    const next = previous ? owners.findIndex((id) => id > previous) : 0;
    const batch = next > 0 ? owners.slice(next) : owners;
    const verified = new Set<string>();
    const timeout = AbortSignal.timeout(120_000);
    const verificationSignal = AbortSignal.any([signal, timeout]);
    let ownersChecked = 0,
      failedOwners = 0,
      oversizedOwners = 0,
      invoiceReads = 0;
    let cursor = previous;
    verifyOwner: for (const owner of batch.slice(0, maxVerificationOwners)) {
      assertCurrent();
      if (timeout.aborted) break;
      const group = groups.get(owner)!;
      const ids = group.subscriptions.map((subscription) => subscription.id);
      if (group.complete) {
        if (ids.length > maxVerificationInvoiceReads) oversizedOwners++;
        else {
          if (invoiceReads + ids.length > maxVerificationInvoiceReads) break;
          evidence.delete(owner);
          const ownerPeriods: StripePaidPeriod[] = [];
          try {
            for (const subscription of group.subscriptions) {
              verificationSignal.throwIfAborted();
              invoiceReads++;
              const period = await read(subscription.id, verificationSignal);
              if (
                period?.subscription_id === subscription.id &&
                period.customer_id === subscription.customer_id
              )
                ownerPeriods.push(period);
            }
          } catch (error) {
            // No proof for this owner can be published from a partial period set.
            if (
              !signal.aborted &&
              (timeout.aborted ||
                (error instanceof StripeClientError &&
                  ['network', 'timeout', 'upstream'].includes(error.code)))
            ) {
              cursor = owner;
              failedOwners++;
              if (timeout.aborted) break;
              continue verifyOwner;
            }
            throw error;
          }
          assertCurrent();
          if (ownerPeriods.length === ids.length) {
            evidence.set(owner, {
              inventory: inventories.get(owner)!,
              observed_at: this.now(),
              periods: ownerPeriods,
            });
            verified.add(owner);
          }
        }
      }
      cursor = owner;
      ownersChecked++;
    }
    assertCurrent();
    const metrics: BillingVerification = {
      owners_checked: ownersChecked,
      owners_waiting: batch.length - ownersChecked - failedOwners,
      failed_owners: failedOwners,
      oversized_owners: oversizedOwners,
      invoice_reads: invoiceReads,
      verification_ms: Math.round(performance.now() - begin),
      action_ms: 0,
    };
    this.state.verification_cursor = cursor === owners.at(-1) ? undefined : cursor;
    this.state.verification = metrics;
    this.state.billing_evidence = { authority, owners: [...evidence] };
    this.persist();
    const periods = new Map<string, StripePaidPeriod>();
    const observedByOwner = new Map<string, number>();
    for (const [owner, record] of evidence) {
      observedByOwner.set(owner, record.observed_at);
      for (const period of record.periods) periods.set(period.subscription_id, period);
    }
    return { periods, observedByOwner, verified, metrics };
  }
  private matchScope() {
    const s = this.store.settings();
    return migrationDigest([
      s.discord_enabled,
      s.discord_guild_id,
      s.onboarding_roles,
      s.membership_tiers,
    ]);
  }
  private async matchingRoster() {
    const s = this.store.settings();
    if (!s.discord_enabled || !s.onboarding_roles || s.onboarding_roles.guild_id !== this.guild())
      return;
    try {
      return await this.options.listDiscordMembers?.();
    } catch {
      return;
    }
  }
  async matchReview() {
    this.scope();
    const status_revision = this.state.revision,
      scope = this.matchScope();
    const roster = this.state.snapshot?.subscriptions.length
      ? await this.matchingRoster()
      : undefined;
    this.checkRevision(status_revision);
    if (this.matchScope() !== scope)
      throw new ServiceError('Discord roles changed. Refresh the matches.');
    const last = Date.parse(this.state.last_sync ?? '');
    const reason =
      !Number.isFinite(last) || this.now() - last > checkoutTtl || this.state.last_error
        ? 'Sync Stripe to refresh these matches.'
        : undefined;
    const { auto, matches, manual } = this.state.snapshot
      ? stripeMatches(
          this.store.settings(),
          this.state.snapshot,
          roster,
          this.state,
          this.now(),
          reason,
        )
      : { auto: [], matches: [], manual: [] };
    // A member may become verifiable between syncs. A read never changes links.
    matches.push(...auto);
    const revision = migrationDigest([status_revision, scope, matches]);
    return { status_revision, revision, matches, manual };
  }
  async confirmMatches(expected: string) {
    const review = await this.matchReview();
    if (review.revision !== expected || !review.matches.length)
      throw new ServiceError('The matches changed. Refresh and review the current members.');
    this.commitReviewedIdentities(
      {
        expected_revision: review.status_revision,
        links: review.matches.map(({ customer_id, discord_user_id, username }) => ({
          customer_id,
          discord_user_id,
          username,
        })),
      },
      () => {},
    );
    return this.status();
  }
  sync(): Promise<StripeIntegrationStatus> {
    this.scope();
    if (this.task) return this.task;
    if (this.stopped) return Promise.reject(new ServiceError('The Stripe connection is stopping.'));
    if (!this.state.api_key)
      return Promise.reject(new ServiceError('Save a restricted Stripe key before syncing.'));
    this.roleCleanup.invalidateProof(
      'Stripe billing is being refreshed; role cleanup waits for verified invoices.',
    );
    this.validatingBilling = true;
    const generation = this.state.generation,
      revision = this.state.revision;
    const controller = new AbortController();
    this.controller = controller;
    const timer = setTimeout(() => controller.abort(), 5 * 60 * 1000);
    timer.unref();
    const current = () => {
      this.scope();
      return (
        !controller.signal.aborted &&
        !this.stopped &&
        this.state.generation === generation &&
        this.state.revision === revision
      );
    };
    const work = async () => {
      try {
        const client = this.clientFactory(this.state.api_key);
        const snapshot = await client.snapshot(controller.signal);
        if (!current())
          throw new ServiceError('Stripe sync canceled because the connection changed or stopped.');
        if (snapshot.mode !== client.mode || snapshot.subscriptions.length > 10_000)
          throw new ServiceError(
            'Stripe returned an unexpected billing catalog. The previous saved data was preserved.',
          );
        const cache = new Map(
          this.state.checkout_cache.map((entry) => [entry.subscription_id, entry]),
        );
        let lookups = 0;
        for (const subscription of snapshot.subscriptions) {
          if (!current())
            throw new ServiceError(
              'Stripe sync canceled because the connection changed or stopped.',
            );
          let saved = cache.get(subscription.id);
          if (
            (!saved || this.now() - saved.checked_at >= checkoutTtl) &&
            lookups < maxCheckoutLookups
          ) {
            const candidates = await client.checkoutIdentityCandidates(
              subscription.id,
              controller.signal,
            );
            if (!current())
              throw new ServiceError(
                'Stripe sync canceled because the connection changed or stopped.',
              );
            saved = { subscription_id: subscription.id, checked_at: this.now(), candidates };
            cache.set(subscription.id, saved);
            lookups++;
          }
          if (saved && this.now() - saved.checked_at < checkoutTtl)
            subscription.identity_candidates.push(...structuredClone(saved.candidates));
        }
        if (!current())
          throw new ServiceError('Stripe sync canceled because the connection changed or stopped.');
        const roleScope = this.matchScope();
        const roster = snapshot.subscriptions.length ? await this.matchingRoster() : undefined;
        if (!current())
          throw new ServiceError('Stripe sync canceled because the connection changed or stopped.');
        if (roster && roleScope === this.matchScope()) {
          const { auto } = stripeMatches(
            this.store.settings(),
            snapshot,
            roster,
            this.state,
            this.now(),
          );
          for (const { customer_id, discord_user_id, username } of auto)
            this.state.links.push({ customer_id, discord_user_id, username });
        }
        const activeIds = new Set(snapshot.subscriptions.map((subscription) => subscription.id));
        this.state.snapshot = snapshot;
        this.state.checkout_cache = [...cache.values()]
          .filter((entry) => activeIds.has(entry.subscription_id))
          .slice(0, 10_000);
        this.state.last_sync = new Date(this.now()).toISOString();
        this.state.last_error = null;
        this.state.revision = randomUUID();
        this.persist();
        clearTimeout(timer);
        const automationRevision = this.state.revision;
        if (this.entitlements.enabled(generation) || this.roleCleanup.enabled(generation)) {
          try {
            if (!client.paidPeriod)
              throw new ServiceError(
                'Stripe automation requires Invoices Read permission and paid-period support.',
              );
            const authorityScope = stripeAuthorityScope(this.store);
            const verifiedCurrent = () => {
              this.scope();
              if (
                this.stopped ||
                controller.signal.aborted ||
                this.state.revision !== automationRevision ||
                this.state.generation !== generation ||
                authorityScope !== stripeAuthorityScope(this.store)
              )
                throw new ServiceError('Stripe paid-period authority changed.');
            };
            const verificationStarted = performance.now();
            const { periods, observedByOwner, verified, metrics } = await this.verifyBillingBatch(
              client.paidPeriod.bind(client),
              snapshot,
              controller.signal,
              verifiedCurrent,
            );
            verifiedCurrent();
            this.roleCleanup.recordProof(
              generation,
              snapshot,
              this.state.links,
              this.state.price_tiers,
              periods,
              observedByOwner,
            );
            const facts = this.entitlements.prepare(
              generation,
              snapshot,
              this.state.links,
              this.state.price_tiers,
              periods,
              observedByOwner,
            );
            this.validatingBilling = false;
            const actionsStarted = performance.now();
            metrics.verification_ms = Math.round(actionsStarted - verificationStarted);
            for (const fact of facts) {
              if (!verified.has(fact.discord_user_id)) continue;
              verifiedCurrent();
              if (controller.signal.aborted || this.state.generation !== generation)
                throw new ServiceError(
                  'Stripe automation stopped before additional access actions.',
                );
              const deferred = fact.action === 'expire' && !this.store.settings().auto_disable;
              if (!this.options.onEntitlement) continue;
              this.entitlements.supersedeHeldPriceReductions(fact);
              if (!this.entitlements.claim(fact, deferred)) continue;
              try {
                const result = await this.options.onEntitlement(fact);
                this.entitlements.finish(
                  fact,
                  deferred || result === 'deferred' ? 'deferred' : true,
                );
              } catch {
                this.entitlements.finish(fact, false);
              }
            }
            verifiedCurrent();
            await this.roleCleanup.reconcile(generation);
            verifiedCurrent();
            metrics.action_ms = Math.round(performance.now() - actionsStarted);
            this.persist();
          } catch (error) {
            if (this.state.generation !== generation || this.state.revision !== automationRevision)
              return this.status();
            delete this.state.billing_evidence;
            this.persist();
            this.roleCleanup.invalidateProof(
              'Stripe paid-period verification could not complete. Subscriber roles were preserved; refresh billing before retrying.',
            );
            this.entitlements.fail(
              error instanceof StripeClientError && error.code === 'forbidden'
                ? 'Stripe automation requires Invoices Read permission. Billing observations were saved; no uncertain access decision was applied.'
                : 'Stripe paid-period verification could not complete. Existing access was preserved; review billing before retrying.',
            );
          }
        }
        return this.status();
      } catch (error) {
        this.scope();
        if (
          !this.stopped &&
          this.state.generation === generation &&
          this.state.revision === revision
        ) {
          this.state.last_error =
            error instanceof StripeClientError
              ? new StripeClientError(error.code, error.resource).message
              : controller.signal.aborted
                ? 'Stripe sync reached its time limit. The previous saved billing data was preserved.'
                : 'Stripe sync failed. The previous saved billing data was preserved.';
          delete this.state.billing_evidence;
          this.persist();
          this.roleCleanup.invalidateProof(
            'Stripe synchronization failed. Subscriber roles are preserved until billing can be verified.',
          );
          this.entitlements.fail(
            'Stripe synchronization failed. Existing access is preserved until billing can be verified.',
          );
        }
        throw new ServiceError(
          error instanceof StripeClientError
            ? new StripeClientError(error.code, error.resource).message
            : 'Stripe sync could not complete. The previous saved billing data was preserved.',
        );
      }
    };
    this.task = work()
      .finally(() => {
        this.validatingBilling = false;
        clearTimeout(timer);
        this.task = null;
        if (this.controller === controller) this.controller = null;
      })
      .then(() => this.status());
    return this.task;
  }
  async reconcileRoleCleanup(): Promise<void> {
    this.scope();
    if (
      this.stopped ||
      !this.state.sync_enabled ||
      this.state.last_error ||
      this.state.snapshot?.mode !== 'live'
    )
      return;
    if (this.task) {
      await this.task.catch(() => {});
      return;
    }
    await this.roleCleanup.reconcile(this.state.generation);
  }
  finishPriceReview(fact: StripeEntitlementFact): void {
    this.entitlements.finish(fact, true);
  }
  /** A current verified decision can restrict manual restoration during the next read-only sync. */
  currentAccountEntitlement(discordId: string): StripeEntitlementFact | undefined {
    const fact = this.entitlements.currentForOwner(discordId);
    if (!fact) return undefined;
    try {
      this.assertEntitlementEvidence(fact, true);
      return structuredClone(fact);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      return undefined;
    }
  }
  private assertEntitlementEvidence(fact: StripeEntitlementFact, allowDuringSync = false): void {
    this.scope();
    if (
      this.stopped ||
      (this.validatingBilling && !allowDuringSync) ||
      this.controller?.signal.aborted ||
      this.state.generation !== fact.generation ||
      this.state.last_error ||
      !this.state.links.some(
        (link) =>
          link.customer_id === fact.customer_id && link.discord_user_id === fact.discord_user_id,
      ) ||
      !this.state.price_tiers.some(
        (entry) => entry.price_id === fact.price_id && entry.tier_id === fact.tier_id,
      )
    )
      throw new ServiceError(
        'Stripe identity, tier or connection changed. Review billing before retrying.',
      );
    this.entitlements.assert(
      fact,
      stripeAuthority(this.state.links, this.state.price_tiers, this.store),
    );
  }
  assertEntitlement(fact: StripeEntitlementFact, check?: StripeEntitlementCheck): void {
    this.assertEntitlementEvidence(fact);
    if (fact.action === 'subscribe' && !check?.evidenceOnly) {
      const cutover = this.state.price_cutovers?.find(({ price_id }) => price_id === fact.price_id);
      // The cached review cannot prove that a later winning price is unrelated to a remap.
      // Preserve access unless this mapping review covered the fresh reduction's exact slots.
      if (!this.state.price_reduction_review_required && !cutover) return;
      const approved = cutover?.owners.find(({ id }) => id === fact.discord_user_id);
      const settings = this.store.settings();
      const owner = fact.discord_user_id;
      const current = new Memberships(this.store).get(owner, settings);
      if (current?.access_mode === 'complimentary') return;
      const limit = (settings.membership_tiers ?? DEFAULT_MEMBERSHIP_TIERS).find(
        ({ id }) => id === fact.tier_id,
      )?.account_limit;
      if (limit === undefined) throw new StripePriceReviewRequired();
      const currentLimit = current?.account_limit ?? 1;
      // Link flags record disable attribution. An unchanged allowance requires
      // live access evidence from the account plan or an imminent disable.
      if (
        currentLimit <= limit &&
        !check?.wouldDisable &&
        !check?.plannedReduction?.hasEnabledTarget
      )
        return;
      const links = this.store.linksForMember(owner);
      const ownership = new MediaOwnerships(this.store).forOwner(owner, settings);
      const affectedTargets = membershipAccessTargets(links, ownership).filter(
        ([slot]) => slot > limit,
      );
      if (
        !approved ||
        (currentLimit !== limit && currentLimit !== approved.prior_slots) ||
        this.priceReductionScope(owner, fact.tier_id, limit, affectedTargets) !== approved.scope ||
        (check?.plannedReduction &&
          JSON.stringify(canonicalMembershipAccessTargets(check.plannedReduction.targets)) !==
            JSON.stringify(affectedTargets))
      )
        throw new StripePriceReviewRequired();
    }
  }
  private requireCurrentReview(revision: string): void {
    this.checkRevision(revision);
    if (this.task)
      throw new ServiceError(
        'Wait for the Stripe sync to finish before reviewing a customer link.',
      );
    const lastSync = Date.parse(this.state.last_sync ?? '');
    if (!Number.isFinite(lastSync) || this.now() - lastSync > checkoutTtl)
      throw new ServiceError('Refresh Stripe billing data before linking a customer.');
    if (!validSnowflake(this.guild()))
      throw new ServiceError(
        'Configure and connect your Discord server before reviewing a customer link.',
      );
  }
  /** Resolve an untrusted suggestion to a fresh guild member for administrator
   * review. Finding a member never approves or saves customer ownership. */
  async resolveCandidate(input: {
    customer_id: string;
    expected_revision: string;
  }): Promise<{ id: string; username: string }> {
    this.requireCurrentReview(input.expected_revision);
    if (!stripeCustomer.test(input.customer_id))
      throw new ServiceError('Select a valid Stripe customer.');
    const rows = this.subscriptions().filter((row) => row.customer_id === input.customer_id);
    if (!rows.length) throw new ServiceError('Sync Stripe before reviewing this customer.');
    const ids = new Set(
      rows.map((row) => row.proposed_discord_id).filter((id): id is string => Boolean(id)),
    );
    if (ids.size !== 1 || rows.some((row) => row.identity_source?.startsWith('Conflicting')))
      throw new ServiceError(
        'This customer has no unique Discord identity suggestion. Select and verify the member manually.',
      );
    if (!this.options.resolveDiscordMember)
      throw new ServiceError('Connect the Discord bot before finding a suggested member.');
    const id = [...ids][0]!;
    let identity: { id?: string; username: string };
    try {
      identity = await this.options.resolveDiscordMember(id);
    } catch {
      throw new ServiceError(
        'Discord member identity could not be verified. Refresh and select the member again.',
      );
    }
    this.requireCurrentReview(input.expected_revision);
    if (identity.id !== id || !cleanText(identity.username, 64))
      throw new ServiceError(
        'Discord member identity could not be verified. Refresh and select the member again.',
      );
    return { id, username: identity.username };
  }
  async linkCustomer(input: {
    customer_id: string;
    discord_user_id: string;
    expected_revision: string;
    expected_username?: string;
  }): Promise<StripeIntegrationStatus> {
    this.checkRevision(input.expected_revision);
    if (this.task)
      throw new ServiceError(
        'Wait for the Stripe sync to finish before reviewing a customer link.',
      );
    const lastSync = Date.parse(this.state.last_sync ?? '');
    if (!Number.isFinite(lastSync) || this.now() - lastSync > checkoutTtl)
      throw new ServiceError('Refresh Stripe billing data before linking a customer.');
    if (
      !stripeCustomer.test(input.customer_id) ||
      !validSnowflake(input.discord_user_id) ||
      !validSnowflake(this.guild())
    )
      throw new ServiceError(
        'Select a saved Stripe customer and a current member of your configured Discord server.',
      );
    if (
      !this.state.snapshot?.subscriptions.some(
        (subscription) => subscription.customer_id === input.customer_id,
      )
    )
      throw new ServiceError('Sync Stripe before linking this customer.');
    if (!this.options.resolveDiscordMember)
      throw new ServiceError('Connect the Discord bot before linking a Stripe customer.');
    const existing = this.state.links.find((link) => link.customer_id === input.customer_id);
    if (existing && existing.discord_user_id !== input.discord_user_id)
      throw new ServiceError(
        'Unlink this Stripe customer before assigning a different Discord owner.',
      );
    let identity: { id?: string; username: string };
    try {
      identity = await this.options.resolveDiscordMember(input.discord_user_id);
    } catch {
      throw new ServiceError(
        'Discord member identity could not be verified. Refresh and select the member again.',
      );
    }
    this.checkRevision(input.expected_revision);
    if (
      identity.id !== input.discord_user_id ||
      !cleanText(identity.username, 64) ||
      (input.expected_username !== undefined && input.expected_username !== identity.username)
    )
      throw new ServiceError(
        'Discord member identity could not be verified. Refresh and select the member again.',
      );
    this.state.links = this.state.links.filter((link) => link.customer_id !== input.customer_id);
    this.state.excluded_customers = this.state.excluded_customers?.filter(
      (id) => id !== input.customer_id,
    );
    this.state.links.push({
      customer_id: input.customer_id,
      discord_user_id: input.discord_user_id,
      username: identity.username,
    });
    this.state.revision = randomUUID();
    this.persist();
    return this.status();
  }
  /** Internal identity-review commit. The caller has just obtained a complete,
   * fresh Discord roster and preflighted exact media IDs. One SQLite transaction
   * persists all reviewed associations; no billing or media API write occurs. */
  commitReviewedIdentities(
    input: {
      expected_revision: string;
      links: Array<{ customer_id: string; discord_user_id: string; username: string }>;
    },
    writeLocal: () => void,
  ): void {
    this.checkRevision(input.expected_revision);
    if (this.task)
      throw new ServiceError('Wait for Stripe synchronization, then refresh the identity review.');
    if (input.links.length > 2500)
      throw new ServiceError('Review fewer customer identities at once.');
    if (input.links.length) {
      const last = Date.parse(this.state.last_sync ?? '');
      if (!this.state.api_key || !Number.isFinite(last) || this.now() - last > checkoutTtl)
        throw new ServiceError('Refresh Stripe billing data before linking a customer.');
    }
    const next = structuredClone(this.state);
    const seen = new Set<string>();
    for (const link of input.links) {
      if (
        !stripeCustomer.test(link.customer_id) ||
        !validSnowflake(link.discord_user_id) ||
        !cleanText(link.username, 64) ||
        seen.has(link.customer_id) ||
        !next.snapshot?.subscriptions.some((item) => item.customer_id === link.customer_id)
      )
        throw new ServiceError(
          'Select each saved Stripe customer once and verify its Discord owner.',
        );
      seen.add(link.customer_id);
      const existing = next.links.find((item) => item.customer_id === link.customer_id);
      if (existing && existing.discord_user_id !== link.discord_user_id)
        throw new ServiceError(
          'Unlink the existing Stripe customer owner before changing ownership.',
        );
      if (existing) Object.assign(existing, link);
      else next.links.push({ ...link });
    }
    if (input.links.length) {
      next.excluded_customers = next.excluded_customers?.filter((id) => !seen.has(id));
      next.revision = randomUUID();
    }
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      writeLocal();
      if (input.links.length)
        this.store.db
          .prepare('INSERT OR REPLACE INTO stripe_integration_state (id,encrypted) VALUES (1,?)')
          .run(this.store.encrypt(next));
      this.store.db.exec('COMMIT');
      this.state = next;
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
  }
  unlinkCustomer(input: {
    customer_id: string;
    expected_revision: string;
  }): StripeIntegrationStatus {
    this.checkRevision(input.expected_revision);
    if (!stripeCustomer.test(input.customer_id))
      throw new ServiceError('Select a valid Stripe customer.');
    if (this.state.links.some((l) => l.customer_id === input.customer_id))
      this.state.excluded_customers = [
        ...new Set([...(this.state.excluded_customers ?? []), input.customer_id]),
      ];
    this.state.links = this.state.links.filter((link) => link.customer_id !== input.customer_id);
    this.state.revision = randomUUID();
    this.persist();
    return this.status();
  }
  recordDiscordHint(input: {
    id: string;
    username: string;
    tier: string;
    source_event: string;
  }): void {
    this.scope();
    if (
      this.stopped ||
      !validSnowflake(this.guild()) ||
      !validSnowflake(input.id) ||
      !cleanText(input.username, 64) ||
      (input.tier !== '' && !cleanText(input.tier, 100)) ||
      !cleanText(input.source_event, 256)
    )
      return;
    if (this.state.hint_receipts.includes(input.source_event)) return;
    this.state.hint_receipts.unshift(input.source_event);
    this.state.hint_receipts = this.state.hint_receipts.slice(0, 2_000);
    this.state.hints = this.state.hints.filter((hint) => hint.id !== input.id);
    this.state.hints.unshift({ ...input, observed_at: new Date(this.now()).toISOString() });
    this.state.hints = this.state.hints.slice(0, maxHints);
    this.persist();
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.controller?.abort();
    this.migrationInventoryController?.abort();
    for (const controller of this.migrationReviewControllers) controller.abort();
    this.migrationReviews.clear();
    await Promise.all([
      this.task?.catch(() => {}),
      this.migrationInventoryTask?.catch(() => {}),
      this.roleCleanup.stop(),
      ...[...this.migrationReviewTasks.values()].map((task) => task.catch(() => {})),
    ]);
  }
}
