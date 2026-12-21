import type { Service } from './service.js';
import type { StripeIntegration } from './stripe-integration.js';
import { household } from './households.js';

export function householdTimeline(service: Service, stripe: StripeIntegration, discordId: string) {
  const { store } = service;
  const settings = store.settings();
  const approved = service.mediaOwnerships.forOwner(discordId, settings);
  const events = store.subscriptionsForMember(discordId, undefined, 50);
  const linkedOperations = new Set(events.map((event) => event.job_id));
  const milestones = [
    ...approved.map((account) => ({
      key: `${account.kind}:${account.account_id}`,
      type: 'ownership' as const,
      at: account.approved_at,
      kind: account.kind,
      username: account.username,
      slot: account.slot,
    })),
    ...events.map((event) => ({
      key: event.id,
      type: 'subscription' as const,
      at: event.created_at,
      action: event.action,
      status: event.stripe_expiry_deferred ? 'deferred' : event.status,
      source: event.source ?? null,
      job_id: event.report_cleared ? undefined : event.job_id,
      invoice: event.stripe_entitlement
        ? {
            paid_through: event.stripe_entitlement.paid_through,
            observed_at: event.stripe_entitlement.observed_at,
            tier_id: event.stripe_entitlement.tier_id,
          }
        : undefined,
    })),
    ...store
      .householdJobSummaries(discordId)
      .filter((job) => !linkedOperations.has(job.id))
      .map((job) => ({
        key: job.id,
        type: 'membership' as const,
        at: job.finished_at ?? job.created_at,
        status: job.outcome_status,
        job_id: job.id,
      })),
    ...store.householdAccessChanges(discordId, settings).map((change) => ({
      key: change.id,
      type: 'access' as const,
      at: change.at,
      kind: change.kind,
      username: change.username,
      disabled: change.disabled,
    })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 50);
  return {
    ...household(service, stripe, discordId),
    milestones,
  };
}

export type HouseholdTimeline = ReturnType<typeof householdTimeline>;
