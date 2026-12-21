// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import MigrationPreviewDialog from './MigrationPreviewDialog';
import { sameAccounts, restoredChoices, type SavedMigration } from './migration-draft';
import type { Api, PreviewUser } from './types';

afterEach(cleanup);
const owner = '123456789012345678';
const suggestion = { id: owner, username: 'crew_owner', slot: 1 };
const row: PreviewUser = {
  source_user_id: 'source',
  source_username: 'crew_owner',
  username: 'crew_owner',
  target_exists: true,
  target_user_id: 'same-id',
  mapping_revision: null,
  stats: null,
  owner_search: 'crew_owner',
};
const binding = {
  source_server_id: 'source-server',
  destination_server_id: 'target-server',
  migration_scope: 'played_favorites' as const,
};
const draft: SavedMigration = {
  ...binding,
  use_snapshots: false,
  revision: 'old',
  choices: { source: { owner_id: '', slot: 1 } },
  users: [
    {
      source_user_id: 'source',
      source_username: 'crew_owner',
      username: 'crew_owner',
      target_user_id: 'same-id',
      mapping_revision: null,
    },
  ],
};
const candidates = [
  ['same-id', 'crew_owner'],
  ['other', 'Other'],
  ['template', 'Template'],
  ['admin', 'Admin'],
  ['disabled', 'Disabled'],
].map(([Id, Name]) => ({
  Id,
  Name,
  Policy: { IsAdministrator: Id === 'admin', IsDisabled: Id === 'disabled' },
}));

function setup(
  users: PreviewUser[],
  options: {
    occupied?: number[];
    saved?: SavedMigration;
    pending?: boolean;
    respond?: (path: string, body: unknown) => Promise<unknown>;
  } = {},
) {
  const api = vi.fn(async (path: string, init?: { body?: unknown }) => {
    if (path === '/api/users') return { jellyfin: candidates, template_user_id: 'template' };
    if (path.startsWith('/api/discord/members?'))
      return {
        members: [
          {
            id: owner,
            username: 'crew_owner',
            membership_active: true,
            occupied_slots: options.occupied,
          },
        ],
        truncated: false,
      };
    if (options.respond) return options.respond(path, init?.body);
    throw new Error('Unexpected request ' + path);
  });
  const startMigration = vi.fn((event) => event.preventDefault());
  render(
    <MigrationPreviewDialog
      review={{
        previewId: 'preview',
        draft: options.saved,
        preview: { users, ...(options.saved ? binding : {}) },
      }}
      api={api as Api}
      close={vi.fn()}
      refreshPreview={vi.fn()}
      startMigration={startMigration}
      busy={new Set(options.pending ? ['migration'] : [])}
    />,
  );
  const form = document.querySelector<HTMLFormElement>('#migration-preview-form')!;
  return {
    api,
    startMigration,
    form,
    values: () => new FormData(form),
    start: screen.getByRole('button', {
      name: options.pending ? 'Starting migration…' : 'Start migration',
    }) as HTMLButtonElement,
  };
}

it('approves suggestions from the single review and never invokes billing, even when membership would fail', async () => {
  const { api, values, start, startMigration } = setup([{ ...row, suggested_owner: suggestion }]);
  await screen.findByRole('option', { name: 'Other' });
  expect(values().get('source')).toBe(owner);
  expect(screen.getByText('@crew_owner · Suggested')).toBeTruthy();
  expect(screen.queryByText(/Review build|Next:|Billing/)).toBeNull();
  fireEvent.click(start);
  expect(startMigration).toHaveBeenCalledOnce();
  expect(api.mock.calls.map(([path]) => path)).toEqual(['/api/users']);
});

it('skips optional links without removing confirmed assignments or touching protected accounts', () => {
  const { values, start } = setup([
    { ...row, suggested_owner: suggestion },
    {
      ...row,
      source_user_id: 'fixed',
      discord_user_id: '222222222222222222',
      owner_basis: 'approved',
    },
    { ...row, source_user_id: 'protected', history_only: true },
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Skip optional links' }));
  expect(values().get('source')).toBe('');
  expect(values().get('fixed')).toBe('222222222222222222');
  expect(document.body.textContent).not.toContain('222222222222222222');
  expect(document.body.textContent).toContain('Linked Discord member');
  expect(values().has('protected')).toBe(false);
  expect(start.disabled).toBe(false);
});

it('pre-fills owner_search and preserves the target of a saved alias while editing its owner', async () => {
  const { values } = setup([{ ...row, mapping_id: 'mapped', owner_search: 'different' }]);
  expect(screen.getByLabelText('Discord owner')).toHaveProperty('value', 'different');
  fireEvent.click(await screen.findByRole('button', { name: 'Select @crew_owner' }));
  expect(values().get('source')).toBe(owner);
  expect(screen.queryByLabelText(/Jellyfin destination/)).toBeNull();
});

it('keeps the matched target only once and excludes the template, disabled accounts and administrators', async () => {
  const { start, values } = setup([row], {
    respond: async (_path, body) => ({
      ...(body as object),
      target_username: 'Other',
      review_token: 'opaque-proof',
    }),
  });
  await screen.findByRole('option', { name: 'Other' });
  expect(screen.getAllByRole('option').map((el) => el.textContent)).toEqual([
    'crew_owner',
    'Other',
  ]);
  fireEvent.change(screen.getByLabelText(/Jellyfin destination/), { target: { value: 'other' } });
  expect(start.disabled).toBe(true);
  await waitFor(() => expect(values().get('account-review-source')).toBe('opaque-proof'));
  expect(start.disabled).toBe(false);
  expect(values().has('target_id')).toBe(false);
});

it('ignores a late target response after restoring the original match and blocks a failed target', async () => {
  let resolve!: (value: unknown) => void;
  const { values, start } = setup([row], {
    respond: async () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  await screen.findByRole('option', { name: 'Other' });
  const target = screen.getByLabelText(/Jellyfin destination/);
  fireEvent.change(target, { target: { value: 'other' } });
  resolve({ target_user_id: 'wrong', source_user_id: 'source', review_token: 'incorrect' });
  await screen.findByRole('alert');
  expect(start.disabled).toBe(true);
  fireEvent.change(target, { target: { value: '' } });
  fireEvent.change(target, { target: { value: 'other' } });
  fireEvent.change(target, { target: { value: '' } });
  resolve({ target_user_id: 'other', source_user_id: 'source', review_token: 'obsolete' });
  await waitFor(() => expect(start.disabled).toBe(false));
  expect(values().has('account-review-source')).toBe(false);
});

it('rehydrates a declined suggestion, serializes saves and retains choices after a failed save', async () => {
  let finish!: (value: unknown) => void;
  const saves: unknown[] = [];
  const { start, values } = setup([{ ...row, suggested_owner: suggestion }], {
    saved: draft,
    respond: async (path, body) => {
      expect(path).toBe('/api/migrations/draft');
      saves.push(body);
      if (saves.length === 1)
        return new Promise((r) => {
          finish = r;
        });
      if (saves.length === 2) throw new Error('Draft unavailable');
      return { draft: { ...draft, revision: 'saved' } };
    },
  });
  expect(values().get('source')).toBe('');
  fireEvent.click(await screen.findByRole('button', { name: 'Select @crew_owner' }));
  expect(saves).toHaveLength(1);
  finish({ draft: { ...draft, revision: 'updated' } });
  await screen.findByText(/Draft unavailable/);
  expect(start.disabled).toBe(true);
  expect(saves[1]).toMatchObject({
    revision: 'updated',
    choices: { source: { owner_id: owner, slot: 1 } },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Retry save' }));
  await waitFor(() => expect(start.disabled).toBe(false));
  expect(values().get('source')).toBe(owner);
});

it('checks every server and account binding before restoring a draft', () => {
  const preview = { ...binding, users: [row] };
  expect(sameAccounts(draft, preview)).toBe(true);
  for (const replacement of [
    { source_server_id: 'replacement' },
    { destination_server_id: 'replacement' },
    { follow_up_job_id: 'unrelated' },
    { migration_scope: 'watched_only' as const },
    { source_snapshot_ids: { source: 'different' } },
  ])
    expect(sameAccounts(draft, { ...preview, ...replacement })).toBe(false);
  for (const key of [
    'source_user_id',
    'source_username',
    'target_user_id',
    'username',
    'mapping_revision',
  ])
    expect(sameAccounts(draft, { ...preview, users: [{ ...row, [key]: 'replacement' }] })).toBe(
      false,
    );
});

it('freezes the form while submitting', () => {
  const { form, startMigration, start } = setup([row], { pending: true });
  expect(start.disabled).toBe(true);
  expect(screen.getByLabelText('Discord owner')).toHaveProperty('disabled', true);
  fireEvent.submit(form);
  expect(startMigration).not.toHaveBeenCalled();
});

it('never promotes a vanished username suggestion to a manual approval on resume', () => {
  const saved = {
    ...draft,
    users: [{ ...draft.users[0], suggested_owner: suggestion }],
    choices: { source: { owner_id: owner, username: suggestion.username, slot: 1 } },
  };
  const replacement = { ...suggestion, id: '222222222222222222' };
  expect(
    restoredChoices(saved, { ...binding, users: [{ ...row, suggested_owner: replacement }] }),
  ).toMatchObject({ reset: true, choices: { source: { owner_id: '' } } });
  expect(restoredChoices(saved, { ...binding, users: [row] }).reset).toBe(true);
  expect(
    restoredChoices(saved, { ...binding, users: [{ ...row, suggested_owner: suggestion }] })
      .choices,
  ).toEqual(saved.choices);
  expect(
    restoredChoices(
      { ...saved, choices: { source: { owner_id: replacement.id, slot: 1 } } },
      { ...binding, users: [row] },
    ).reset,
  ).toBe(false);
});

it('F-7 suggests the two remaining slots on the first household submit', async () => {
  const { values, start, startMigration } = setup(
    ['kid_ava', 'kid_ben'].map((name) => ({
      ...row,
      source_user_id: name,
      source_username: name,
      username: name,
      owner_search: undefined,
    })),
    { occupied: [1] },
  );
  fireEvent.change(screen.getByLabelText('Discord owner'), { target: { value: 'crew_owner' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Select @crew_owner' }));
  expect([values().get('slot-kid_ava'), values().get('slot-kid_ben')]).toEqual(['2', '3']);
  fireEvent.click(start);
  expect(startMigration).toHaveBeenCalledOnce();
});
