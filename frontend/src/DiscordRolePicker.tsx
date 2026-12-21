import { useEffect, useState } from 'react';
import type { Api } from './types';

type DiscordRole = { id: string; name: string };
type RoleList = { guild_id: string; roles: DiscordRole[] };

export function useDiscordRoles(api: Api, guild: string) {
  const [attempt, setAttempt] = useState(0);
  const [list, setList] = useState<RoleList>();
  const [error, setError] = useState('');
  useEffect(() => {
    setList(undefined);
    setError('');
    if (!guild) return;
    const controller = new AbortController();
    void api<RoleList>('/api/discord/onboarding-roles', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (value.guild_id !== guild) {
          setError('The connected Discord server changed. Reload Settings.');
          return;
        }
        setList(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load Discord roles.');
      });
    return () => controller.abort();
  }, [api, guild, attempt]);
  return {
    roles: list?.guild_id === guild ? list.roles : undefined,
    error,
    refresh: () => setAttempt((value) => value + 1),
  };
}

export function DiscordRolePicker({
  id,
  label,
  roles,
  selected,
  onChange,
  placeholder = 'Choose a role',
  reserved,
}: {
  id: string;
  label: string;
  roles: DiscordRole[];
  selected: string;
  onChange: (value: string) => void;
  placeholder?: string;
  reserved?: Set<string>;
}) {
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const role of roles) {
    if (names.has(role.name)) duplicates.add(role.name);
    names.add(role.name);
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={selected} onChange={(event) => onChange(event.target.value)}>
        <option value="">{placeholder}</option>
        {selected && !roles.some((role) => role.id === selected) && (
          <option value={selected} disabled>
            Saved role unavailable
          </option>
        )}
        {roles.map((role) => (
          <option
            key={role.id}
            value={role.id}
            disabled={role.id !== selected && reserved?.has(role.id)}
          >
            {duplicates.has(role.name) ? `${role.name} · ${role.id}` : role.name}
          </option>
        ))}
      </select>
    </div>
  );
}
