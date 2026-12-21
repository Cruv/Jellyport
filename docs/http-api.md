# Jellyport HTTP API

The browser uses authenticated session cookies. Mutating API requests require the session's `X-CSRF-Token`; get an anonymous session from `GET /api/session` before calling `POST /api/login` with a Jellyfin `username` and `password`. First-run setup uses the same CSRF protection and validates a pre-created Jellyfin API key and the server identity before pairing. With secure cookies enabled on an unpaired installation, qualifying local setup requests use a separate HttpOnly, SameSite Strict cookie scoped to `/api`, without the Secure attribute. It is accepted only for setup and is cleared when pairing finishes. Setup does not establish an administrator session; a separate Jellyfin administrator sign-in is required. Ordinary session cookies retain the configured Secure setting. Jellyfin access tokens and API keys are not returned to the browser. `/health` is unauthenticated. There is no public subscription webhook endpoint.

| Operation | Endpoint |
| --- | --- |
| Read or update configuration | `GET` / `PUT /api/settings` |
| Connect Jellyfin and complete first-run setup | `GET /api/setup`, `POST /api/setup/connect`, `POST /api/setup/complete` |
| Suggest library path mappings | `GET /api/setup/path-mappings` |
| Discover Discord servers, roles, text channels and announcing bots | `POST /api/discord/setup` |
| Read eligible paid onboarding roles | `GET /api/discord/onboarding-roles` |
| Replace the background key with a pre-created key | `POST /api/auth/service-key` with `{"api_key": "NEW_KEY"}` |
| Read, save, or remove account roles | `GET` / `POST /api/account-roles`, `DELETE /api/account-roles/:id` |
| Capture supported Jellyfin user settings | `POST /api/account-roles/import` |
| Assign or unassign saved roles without remote writes | `POST /api/account-roles/assign`, `POST /api/account-roles/unassign` |
| Queue selected role setting groups for assigned users | `POST /api/account-roles/apply` |
| Test server connections | `POST /api/connections/test` |
| Inspect saved Emby history or Jellyfin matching catalog imports | `GET /api/source-snapshots`, `GET /api/destination-catalog` |
| Start an import of the latest completed backup | `POST /api/source-snapshots/refresh`, `POST /api/destination-catalog/refresh` (accepted background work) |
| Save each independent daily import schedule | `PUT /api/source-snapshots/schedule`, `PUT /api/destination-catalog/schedule` with `enabled`, `hour`, `minute`, `time_zone`, `expected_revision`; Emby also requires `scope` |
| List source and destination users | `GET /api/users` |
| Read the combined user directory | `GET /api/user-directory` |
| Save a selected account's family flag and private owner notes | `POST /api/account-profiles` |
| Enable or disable a reviewed media account | `POST /api/accounts/access` |
| Explicitly link an existing Jellyfin account to a Discord owner | `POST /api/accounts/link` |
| Search Discord server members | `GET /api/discord/members?query=USERNAME_OR_NICKNAME_PREFIX` |
| Read or stop private administrator alerts | `GET /api/discord/admin-alerts`, `POST /api/discord/admin-alerts/disable` |
| [Manage daily sync and Emby cutover](sync-cutover.md) for selected roster revisions | `POST /api/migrations/lifecycle` |
| Read or approve the saved migration plan | `GET` / `POST /api/migrations/plan` |
| Read, save or remove a migration draft | `GET` / `PUT` / `DELETE /api/migrations/draft` |
| Start background migration history review | `POST /api/migrations/preview` (202 Accepted) |
| Poll or cancel an owned history review | `GET` / `DELETE /api/migrations/preview/{id}` |
| Queue a reviewed migration | `POST /api/migrations` |
| Review and create a new account | `POST /api/accounts/review`, `POST /api/accounts` |
| Read managed memberships or provision a member's account allowance | `GET /api/memberships`, `POST /api/memberships/provision` |
| Save a paid or complimentary access policy without media account changes | `POST /api/memberships/access` |
| Discover safe Discord organization roles | `GET /api/discord/tag-roles` |
| Read Stripe status and private cleanup reports | `GET /api/stripe/status` |
| Discover selectable subscriber roles for cleanup | `GET /api/stripe/cleanup-roles` |
| Configure Stripe connection, billing or role cleanup with revision checks | `POST /api/stripe/config` |
| Preview or apply Discord organization role changes | `POST /api/discord/tags/preview`, `POST /api/discord/tags/apply` |
| Inspect or recover an incomplete creation | `GET /api/accounts/recovery`, `POST /api/accounts/recover` |
| Read live progress | `GET /api/jobs/live` |
| Recover a job by submission receipt | `GET /api/jobs/receipts/:id` |
| List or inspect jobs | `GET /api/jobs`, `GET /api/jobs/{job_id}` |
| Cancel queued or running work and preserve applied changes | `POST /api/jobs/{job_id}/cancel` |
| Delete reviewed finished activity and migration reports locally | `POST /api/jobs/cleanup` with `{"job_ids":["JOB_ID"]}` |
| Inspect or configure automatic report retention | `GET /api/jobs/retention`, `PUT /api/jobs/retention` with `{"retention_days":30}` (`0` disables) |
| Consume retained credentials | `POST /api/jobs/{job_id}/credentials` |
| Review, apply, or ignore membership events | `GET /api/subscriptions`, `POST /api/subscriptions/{event_id}/apply`, `POST /api/subscriptions/{event_id}/ignore` |

## Discord discovery

Send a JSON object to `POST /api/discord/setup` with a draft `token`, or omit
that field to use the saved bot token. The response contains the application ID
and the servers the bot has joined. Send the selected `guild_id` in a second
request to populate `roles`, `channels` and `bots` for that server. Each choice
has an `id` and a `name`. The server list is bounded to five pages of 200.
The bot list comes from managed role metadata. Discovery neither saves settings
nor starts a Discord connection. Keep the token in the request body only.

## Migration requests

The preview and submission endpoints default new requests to `migration_scope: "played_favorites"`. That scope transfers only positive played and favorite flags. Explicit `"watched_only"` keeps played-only transfer; the legacy `"complete"` value is accepted but normalized to `"watched_only"` and does not restore broader personal-data migration. Unknown and non-string values are rejected. For example, start a review with `{"source_user_ids":["EMBY_USER_ID"],"migration_scope":"played_favorites"}` and use that reviewed scope when queuing it. Older persisted jobs and approvals retain their original played-only scope; prepare a fresh migration to include favorites.

`POST /api/migrations/preview` returns `{id, status, progress}` immediately. Poll its ID for `status: "running"`, `"ready"`, or `"failed"`; `progress` contains completed user count `processed` and selected user count `total`. A ready response includes `preview: {users, mode, migration_scope}`, and a failed response includes a sanitized `error`. All review users have `history_deferred: true` and `stats: null`; clients must not treat those unknown counts as zero. The browser polls once per second. Polling requires the same currently authorized administrator session; canceling also requires its CSRF token. Expired, cleared, or another session's IDs return 404. Tasks remain in memory, with at most two running and sixteen retained tasks; previews never launch catalog or history scans. Persistent jobs have a separate cancel route: queued cancellation removes the encrypted request, and active cancellation preserves applied changes and requires review before rerunning.

API contracts were checked against [Emby API-key authentication](https://dev.emby.media/doc/restapi/API-Key-Authentication.html), [Emby user items](https://dev.emby.media/reference/RestAPI/ItemsService/getUsersByUseridItems.html), and Jellyfin's [user controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/UserController.cs) and [playstate controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/PlaystateController.cs). Run a migration preview and test one account on your server versions before a bulk migration.


## Create with a chosen name

An administrator can pick a Discord member and edit the prefilled Jellyfin name. For a custom name, submit the same `username`, `discord_user_id` and `expected_discord_username` to the account review and creation endpoints. Use the actual Discord username returned for that member. Jellyport rechecks the exact ID, username and server. This path applies only to a new primary Jellyfin account. It cannot adopt an existing login, recover credentials, move history or override a confirmed mapping.
