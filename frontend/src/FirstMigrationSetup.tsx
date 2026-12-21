import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Heading, Icon, Loading } from './components';
import { DiscordSetupPanel } from './DiscordSetupPanel';
import { useWorkflowAction } from './WorkflowRequirements';
import { ApiResponseError, type Api, type Settings, type Users } from './types';

type Mapping = Settings['path_mappings'][number];

function safeMessage(error: unknown, fallback: string) {
  return error instanceof ApiResponseError ? error.message : fallback;
}

export default function FirstMigrationSetup({
  api,
  dismiss,
  migrate,
}: {
  api: Api;
  dismiss: () => void;
  migrate: () => void;
}) {
  const readiness = useWorkflowAction('migrate');
  const [settings, setSettings] = useState<Settings>();
  const [discordSettings, setDiscordSettings] = useState<Settings>();
  const [reload, setReload] = useState(0);
  const [users, setUsers] = useState<Users>();
  const [retry, setRetry] = useState(0);
  const [templatesError, setTemplatesError] = useState('');
  const [template, setTemplate] = useState<string>();
  const [proposals, setProposals] = useState<Mapping[]>();
  const [pathsError, setPathsError] = useState(false);
  const [picked, setPicked] = useState<Mapping[]>([]);
  const [compare, setCompare] = useState(0);
  const [discordOpen, setDiscordOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const secret = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const connected = !!(settings?.emby_url && settings.emby_api_key_set);
  const selecting = connected && !editing;

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api<Settings>('/api/settings', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    })
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load the saved connections.');
      });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, [api, reload]);
  useEffect(() => {
    const key = secret.current;
    return () => {
      if (key) key.value = '';
    };
  }, [settings, editing]);

  // Retire the previous connection's choices as soon as reload or editing begins.
  // Waiting for the next fetch effect would briefly display them with fresh settings.
  useEffect(() => {
    setTemplatesError('');
    setUsers(undefined);
    if (!selecting) return;
    const controller = new AbortController();
    void api<Users>('/api/users', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (value.errors?.jellyfin) setTemplatesError('Could not load Jellyfin users.');
        else if (value.errors?.emby) setTemplatesError('Could not load Emby users.');
        else setUsers(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setTemplatesError('Could not load users.');
      });
    return () => controller.abort();
  }, [api, selecting, retry]);

  useEffect(() => {
    setProposals(undefined);
    setPicked([]);
    setPathsError(false);
    if (!selecting) return;
    const controller = new AbortController();
    void api<{ proposals: Mapping[] }>('/api/setup/path-mappings', {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    })
      .then(({ proposals }) => {
        if (!controller.signal.aborted) setProposals(proposals);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPathsError(true);
      });
    return () => controller.abort();
  }, [api, selecting, compare]);

  async function submit(event: FormEvent<HTMLFormElement>, connect: boolean) {
    event.preventDefault();
    if (!settings || request.current) return;
    const changes: Record<string, unknown> = {};
    if (connect) {
      const data = new FormData(event.currentTarget);
      // Check the URL revision with the key even on replacement. A concurrent server
      // edit must never direct this credential to an unreviewed address.
      changes.emby_url = String(data.get('emby_url') ?? '').trim();
      changes.emby_api_key = secret.current!.value.trim();
      secret.current!.value = '';
      if (!changes.emby_api_key) {
        setError('Enter your Emby API key.');
        return;
      }
    } else {
      if (template && (settings.default_role_id || template !== settings.template_user_id))
        changes.template_user_id = template;
      if (template && settings.default_role_id) changes.default_role_id = '';
      if (picked.length) changes.path_mappings = [...settings.path_mappings, ...picked];
    }
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const fields = Object.keys(changes);
      if (fields.length) {
        const saved = await api<Settings>('/api/settings', {
          method: 'PUT',
          body: {
            changes,
            expected_revisions: Object.fromEntries(
              fields.map((key) => [key, settings.field_revisions?.[key] ?? '0']),
            ),
          },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        });
        if (controller.signal.aborted) return;
        setSettings(saved);
        setPicked([]);
      }
      if (connect) {
        setEditing(false);
        return;
      }
      const result = await readiness.refresh();
      if (controller.signal.aborted) return;
      if (readiness.managed && !result?.actions.migrate.ready) {
        setError(
          result?.actions.migrate.blockers[0]?.message || 'Could not verify your setup. Try again.',
        );
        return;
      }
      migrate();
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(
          safeMessage(reason, 'Could not confirm the save. Reload setup to see what changed.'),
        );
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const templates =
    users?.jellyfin.filter(
      (row) => row.Policy?.IsAdministrator === false && row.Policy.IsDisabled === false,
    ) ?? [];
  const selected =
    template ?? (settings?.default_role_id ? '' : (settings?.template_user_id ?? ''));
  const valid = selected
    ? templates.some((row) => row.Id === selected)
    : !!settings?.default_role_id;
  const paths = proposals?.filter(
    (row) => !settings?.path_mappings.some((old) => old.source === row.source),
  );
  return (
    <div className="page-stack">
      <Heading
        title="Set up your first migration"
        description="Connect Emby and choose how new Jellyfin accounts get their permissions."
        actions={
          <button className="btn btn-quiet" type="button" disabled={busy} onClick={dismiss}>
            View overview
          </button>
        }
      />
      {!!error && (
        <div className="error-block" role="alert">
          {error}{' '}
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setSettings(undefined);
              setTemplate(undefined);
              setDiscordSettings(undefined);
              setReload((n) => n + 1);
            }}
          >
            Reload setup
          </button>
        </div>
      )}
      {!settings ? (
        !error && <Loading />
      ) : (
        <section className="panel setup-checklist" aria-label="Migration setup checklist">
          <div className="panel-body form-stack">
            <div className="setup-server">
              <Icon name="jellyfin" />
              <span>
                Jellyfin connected · <strong>{settings.jellyfin_url}</strong>
              </span>
            </div>
            {selecting ? (
              <div className="setup-server">
                <Icon name="emby" />
                <span>
                  Emby connected · <strong>{settings.emby_url}</strong>
                </span>
                <button
                  className="text-button"
                  type="button"
                  disabled={busy}
                  onClick={() => setEditing(true)}
                >
                  Change connection
                </button>
              </div>
            ) : (
              <form className="form-stack" onSubmit={(event) => void submit(event, true)}>
                <h2>Connect Emby</h2>
                <div className="field-row">
                  <div className="field">
                    <label htmlFor="guide-emby-url">Emby server URL</label>
                    <input
                      id="guide-emby-url"
                      name="emby_url"
                      type="url"
                      defaultValue={settings.emby_url}
                      placeholder="http://emby:8096"
                      autoComplete="off"
                      required
                      disabled={busy}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="guide-emby-key">Emby API key</label>
                    <input
                      id="guide-emby-key"
                      ref={secret}
                      type="password"
                      autoComplete="new-password"
                      required
                      disabled={busy}
                    />
                  </div>
                </div>
                <div className="button-row">
                  <button className="btn btn-primary" type="submit" disabled={busy}>
                    {busy ? 'Connecting…' : 'Connect Emby'}
                  </button>
                  {editing && (
                    <button
                      className="btn btn-quiet"
                      type="button"
                      disabled={busy}
                      onClick={() => setEditing(false)}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            )}
            <div className="field">
              <label htmlFor="guide-template">Jellyfin template user</label>
              <select
                id="guide-template"
                disabled={!selecting || !users || busy}
                value={selected}
                onChange={(event) => setTemplate(event.target.value)}
              >
                <option value="">
                  {settings.default_role_id
                    ? 'Keep the saved account role'
                    : 'Choose an existing Jellyfin user'}
                </option>
                {templates.map((user) => (
                  <option key={user.Id} value={user.Id}>
                    {user.Name}
                  </option>
                ))}
              </select>
              <small>New Jellyfin accounts copy these permissions.</small>
              {selecting && (templatesError || (users && !templates.length && !valid)) && (
                <div role="alert">
                  {templatesError || 'Create a regular Jellyfin user to use as a template.'}{' '}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setRetry((value) => value + 1)}
                  >
                    Refresh users
                  </button>
                </div>
              )}
            </div>
            {selecting && !paths && !pathsError && (
              <p className="section-note" role="status">
                Comparing library paths…
              </p>
            )}
            {selecting && !!paths?.length && (
              <div className="field">
                <h3>Suggested library paths</h3>
                <p className="section-note">Choose matching folders from Emby and Jellyfin.</p>
                {paths.map((row) => (
                  <label className="check-label" key={row.source}>
                    <input
                      className="checkbox"
                      type="checkbox"
                      disabled={busy}
                      checked={picked.includes(row)}
                      onChange={(event) =>
                        setPicked(
                          event.target.checked
                            ? [...picked, row]
                            : picked.filter((item) => item !== row),
                        )
                      }
                    />
                    <span>
                      {row.source} → {row.target}
                    </span>
                  </label>
                ))}
              </div>
            )}
            {selecting && pathsError && (
              <p className="section-note">
                Could not compare library paths.{' '}
                <button
                  className="text-button"
                  type="button"
                  onClick={() => setCompare((n) => n + 1)}
                >
                  Retry comparison
                </button>
              </p>
            )}
            <details
              className="help-disclosure"
              onToggle={(event) => setDiscordOpen(event.currentTarget.open)}
            >
              <summary>
                Discord{' '}
                {discordSettings?.discord_enabled || settings.discord_enabled
                  ? '· configured'
                  : '· optional'}
              </summary>
              {discordOpen && (
                <DiscordSetupPanel
                  api={api}
                  settings={discordSettings ?? settings}
                  onSaved={async () => setDiscordSettings(await api<Settings>('/api/settings'))}
                />
              )}
            </details>
            <form onSubmit={(event) => void submit(event, false)}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !selecting || !users || !valid}
              >
                {busy && selecting ? 'Saving…' : 'Continue to migration'}
              </button>
            </form>
          </div>
        </section>
      )}
    </div>
  );
}
