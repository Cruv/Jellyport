import { DiscordRolePicker, useDiscordRoles } from './DiscordRolePicker';
import type { Api, MembershipTier, OnboardingRoles, Settings } from './types';

export default function OnboardingRolesPanel({
  choices,
  api,
  settings,
  tiers,
  value,
  onChange,
}: {
  choices?: { id: string; name: string }[];
  api: Api;
  settings: Settings;
  tiers: MembershipTier[];
  value: OnboardingRoles | undefined;
  onChange: (value: OnboardingRoles | undefined) => void;
}) {
  const guild = settings.discord_enabled ? settings.discord_guild_id : '';
  const { roles: saved, error, refresh } = useDiscordRoles(api, choices ? '' : guild);
  const roles = choices ?? saved;
  const selected =
    value?.guild_id === guild
      ? value
      : {
          guild_id: guild,
          verified_role_id: '',
          tos_role_id: '',
          tiers: [],
        };
  const excluded = new Set([
    guild,
    settings.discord_admin_role_id,
    settings.discord_emby_role_id,
    settings.discord_jellyfin_role_id,
    settings.discord_role_events && settings.discord_member_role_id,
  ]);
  const paid = selected.tiers.filter((row) => tiers.some((tier) => tier.id === row.tier_id));
  const available = roles?.filter((role) => !excluded.has(role.id));
  const reserved = new Set([
    selected.verified_role_id,
    selected.tos_role_id,
    ...paid.map((entry) => entry.role_id),
  ]);
  const change = (patch: Partial<OnboardingRoles>) =>
    onChange({ ...selected, tiers: paid, ...patch });
  return (
    <>
      <p className="section-note">
        New subscribers need both required roles and one paid tier role assigned by MEE6.
      </p>
      {!guild ? (
        <p role="status">Connect the bot in Discord settings to choose roles.</p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : !available ? (
        <p role="status">Loading Discord roles…</p>
      ) : (
        <>
          <div className="field-row">
            <DiscordRolePicker
              id="onboarding-verified"
              label="Verified Crewmember"
              roles={available}
              reserved={reserved}
              selected={selected.verified_role_id}
              onChange={(verified_role_id) => change({ verified_role_id })}
            />
            <DiscordRolePicker
              id="onboarding-tos"
              label="Blackbeard ToS"
              roles={available}
              reserved={reserved}
              selected={selected.tos_role_id}
              onChange={(tos_role_id) => change({ tos_role_id })}
            />
          </div>
          {tiers.map((tier, index) => (
            <DiscordRolePicker
              key={index}
              id={`onboarding-tier-${index}`}
              label={`${tier.name} · ${tier.account_limit} account${tier.account_limit === 1 ? '' : 's'}`}
              roles={available}
              reserved={reserved}
              placeholder="No paid role"
              selected={paid.find((row) => row.tier_id === tier.id)?.role_id ?? ''}
              onChange={(role_id) => {
                const next = paid.filter((row) => row.tier_id !== tier.id);
                if (role_id) next.push({ tier_id: tier.id, role_id });
                change({ tiers: next });
              }}
            />
          ))}
        </>
      )}
      <div className="button-row">
        {!choices && guild && (error || available) && (
          <button className="btn btn-quiet" type="button" onClick={refresh}>
            Refresh roles
          </button>
        )}
        {value && (
          <button className="btn btn-quiet" type="button" onClick={() => onChange(undefined)}>
            Clear role choices
          </button>
        )}
      </div>
    </>
  );
}
