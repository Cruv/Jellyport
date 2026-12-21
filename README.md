# Jellyport

Jellyport is a self-hosted web app for moving one or several users from Emby to Jellyfin, creating accounts with saved permission and preference roles, and optionally delivering new credentials through Discord. One Discord owner can manage paid or complimentary access with Emby-only, Jellyfin-only, or both kinds of accounts. Jellyfin provisioning is optional, with up to three account slots. Independent accounts do not require Discord or a subscription. It also provides an administrator review queue for MEE6 membership announcements and Discord membership role changes, with optional automatic provisioning and access removal.

For paid signups, see [private onboarding with MEE6 tier roles](docs/discord-onboarding.md). The paid tier, Verified Crewmember and Blackbeard ToS must all be present in the same Discord server.

The app uses TypeScript throughout: React/Vite for the web interface, Fastify on Node.js for the API, discord.js for the optional bot, and SQLite for encrypted settings, account links, audit records, and queued jobs. Docker packages the built interface and API together.

Automated tests and isolated demos cover the implemented workflows. The source API was verified with isolated Emby 4.10.1.0, and plugin history imports with private copies of Emby 4.10.1.0 / Backup & Restore 1.8.7.0 backups. A completed 4.10.2.0 backup was used to check the schema, and synthetic end-to-end imports cover newer plugin labels and compatible backups from before a server upgrade. Backup imports and live captures validate the data layout they read. See [capabilities](docs/migration-capabilities.md) and the dated [performance evidence](docs/performance-safety.md) for the specific environments tested.

![Jellyport demo dashboard](docs/jellyport-preview.jpg)

## Using Jellyport on a phone

The interface adapts to the available viewport and touch input automatically,
including landscape orientation. Compact layouts use a navigation drawer, account
cards, and five records per page by default. An explicit rows-per-page choice is
kept when the layout changes. Larger touch controls, readable form inputs,
safe-area spacing, and dialogs that follow the visible viewport support quick
administration from a phone. Layout detection stays in the browser.

Workspace pages and tabs have bookmarkable addresses, so reload and browser
Back/Forward restore the selected view. Addresses contain only page and tab
names; account identities, search filters, unsaved forms and credentials are not
stored in them. Reload opens editors with fresh fields and does not repeat an
operation or its approval.

Automated browser coverage includes the iPhone 16 Pro Max Safari/WebKit device
profile in portrait and landscape, alongside desktop and generic mobile Chromium
checks. See [interface regression testing](docs/development.md#automated-interface-regressions)
for the test environment and its scope.

## Run with Docker Compose

### Portainer or a prebuilt image

The public image is `ghcr.io/cruv/jellyport:latest`, published for Linux x86-64 and ARM64 after runtime changes pass main-branch CI and image checks. Portainer can pull it without GitHub credentials. Each publication includes a `sha-<full-commit-sha>` tag for selecting a source revision. Versioned releases also include a `v<version>` image tag. Pin the manifest digest to select the exact image bytes. See [delivery gates and tags](docs/development.md#merge-and-publication-gates).

Select the version number in Jellyport to see the release date, release notes, and running commit. Compare the running commit with the source commit on [GitHub Releases](https://github.com/Cruv/Jellyport/releases), or browse the [changelog](CHANGELOG.md).

Paste [examples/compose.portainer.yaml](examples/compose.portainer.yaml) into Portainer's stack editor, or use this equivalent example:

```yaml
---
services:
  jellyport:
    image: ghcr.io/cruv/jellyport:latest
    container_name: jellyport
    user: "1000:1000" # Host UID:GID.
    environment:
      - JELLYPORT_DATA_DIR=/data
      - JELLYPORT_SECURE_COOKIE=false # Set true for browser HTTPS; local setup still works.
      - JELLYPORT_ALLOWED_HOSTS=${JELLYPORT_ALLOWED_HOSTS:-} # Optional proxy/custom DNS hostnames.
      - TZ=Etc/UTC # Optional.
    volumes:
      - "/path/to/jellyport:/data"
    ports:
      - "8000:8000"
    restart: unless-stopped
    stop_grace_period: 35s
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    read_only: true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=16m
    pids_limit: 128
```

Replace the host path and prepare that dedicated directory on your Docker host before deployment:

```sh
sudo install -d -m 700 -o 1000 -g 1000 /path/to/jellyport
```

`user: "1000:1000"` sets the real process UID and GID; change it and the directory owner together if your host uses different IDs. Jellyport does not use `PUID` or `PGID` environment variables.

Create a dedicated API key in Jellyfin's **Dashboard → Advanced → API Keys** first, then open `http://YOUR_LAN_IP:8000` or `http://localhost:8000` and complete the setup wizard with your Jellyfin server URL and that key. Set the public Jellyfin URL; selecting a legacy template user is optional. Initial pairing requires both a private connection source and a local hostname or private IP address; complete it before exposing any reverse proxy. The first qualifying visitor can pair the installation.

For browser access through HTTPS, set `JELLYPORT_SECURE_COOKIE=true` and add the reverse-proxy hostname to `JELLYPORT_ALLOWED_HOSTS`, for example `jellyport.example.com` (comma-separated hostnames, without schemes or ports). You can set these before first deployment: the local wizard uses a separate setup-only cookie that works over HTTP and is cleared when pairing finishes. Then open the HTTPS address and sign in with an enabled Jellyfin administrator account. The administrator session still requires HTTPS when secure cookies are enabled. For an HTTP-only installation, leave the setting `false`. Choose a saved default account role or a template before creating or migrating accounts.

Preserve the browser's Host header. IP literals, single-label local names, and `.local`, `.localhost`, or `.home.arpa` names work by default. A public hostname cannot perform initial pairing. Use [examples/compose.shared-network.yaml](examples/compose.shared-network.yaml) when joining an existing media-server network from a separate stack; set `JELLYPORT_MEDIA_NETWORK` to the actual Docker network name. Jellyport connects through server APIs and only needs its own `/data` mount. It does not need access to media files or the Jellyfin configuration directory.

Use HTTPS or an encrypted VPN to protect API keys, administrator passwords, and session cookies in transit. Review [the security assessment and deployment assumptions](docs/security-review.md) before exposing the administration interface.

For network details, updates, backups, and moving an existing named-volume deployment, see [Docker and Portainer deployment](docs/docker-deployment.md).

### Build from source

From a checkout of this repository:

```sh
cp .env.example .env
docker compose up -d --build
```

For an HTTPS deployment, set `JELLYPORT_SECURE_COOKIE=true` and `JELLYPORT_ALLOWED_HOSTS` in `.env` before starting the container. Open [http://127.0.0.1:8000](http://127.0.0.1:8000) and complete setup with your Jellyfin server URL and a pre-created API key, then open the HTTPS reverse-proxy address to sign in with your Jellyfin administrator account. The local wizard works with secure cookies already enabled; changing the variable or restarting solely for setup is unnecessary. Compose binds to `127.0.0.1:8000` by default; an SSH tunnel can provide localhost access from another machine during setup. A proxy in another container needs a route to the host or an explicitly configured shared Docker network. For HTTP-only access, leave `JELLYPORT_SECURE_COOKIE=false`.

The container must be able to reach both media servers. A server URL containing `localhost` refers to the Jellyport container itself. Use reachable hostnames or addresses; reverse proxy base paths are supported.

Serve Jellyport at the root of its own host/subdomain. Run one application worker/replica: mutation coordination, the Discord Gateway connection, and admin sessions are local to that process. Account mutations are serialized, with the lock released between users in a bulk job so other account operations can run.

## Set up Jellyfin sign-in and your servers

The first-run wizard links Jellyport to one Jellyfin server using an API key you create beforehand:

1. Sign in to Jellyfin as an administrator and open **Dashboard → Advanced → API Keys**.
2. Create a dedicated key. `Jellyport` is a useful label, but any name is accepted. Copy the key.
3. Enter the Jellyfin server URL and paste the key into Jellyport's setup wizard. Select an optional legacy template and set the public Jellyfin URL, then finish setup.
4. Sign in to Jellyport with an enabled Jellyfin administrator's username and nonempty password. Completing setup does not sign you in to the administration console.

Jellyport validates the key and server identity before pairing. The pending key stays in server memory until setup finishes; the saved key is encrypted in the data directory. Keys are never returned in browser responses or stored in browser storage. Jellyport does not create, delete, or revoke API keys. No setup password or API-key environment variable is required. The Jellyfin dashboard's [Advanced navigation](https://github.com/jellyfin/jellyfin-web/blob/master/src/apps/dashboard/components/drawer/sections/AdvancedDrawerSection.tsx) contains the API Keys page.

The wizard can finish without a template user. After setup, use **Account roles** to capture an enabled, non-administrator Jellyfin account's supported settings, then choose that saved role as the default in Settings. Alternatively, select a legacy template user in Settings to copy its policy and configuration during provisioning. A default account role takes precedence when both are configured. Set the public Jellyfin URL that users should receive in their credential message, and configure the Emby source URL and API key in Settings.

After setup, sign in with the linked server's Jellyfin administrator username and password. Only enabled administrator accounts are accepted. Jellyport keeps each interactive Jellyfin token in server memory, checks the account's authorization on protected requests, and revokes that token on sign-out. The background API key is separate, so signing out does not interrupt queued work or the optional bot. Jellyfin sign-in requires the linked server to be reachable.

Settings keeps the sign-in server address fixed. To replace the background key, create another key in Jellyfin first, then paste it into the API-key replacement field in Settings while signed in as an administrator. A connection or key change invalidates queued work that captured the previous settings; review and start a new job afterward. Running work stops at its next connection guard, while already accepted remote operations can still finish. Manually revoke obsolete keys in Jellyfin's dashboard. Use the [local authentication reset](docs/docker-deployment.md#reset-jellyfin-pairing) to recover access or update the linked server's address. Linking a different Jellyfin server requires a new Jellyport data directory, because existing account links and jobs belong to the original server.

Save your Emby settings and test the connections. The Emby key needs access to its users and their library data; Emby is used as a read-only source. Discord and all automatic actions are disabled by default; the web app can operate without a bot.

If the same media files have different mount paths on the two servers, configure source-to-target path prefix mappings. For example, the settings API accepts:

```json
{"path_mappings": [{"source": "/mnt/media", "target": "/media"}]}
```

API keys and the Discord bot token are encrypted in the application database. Leaving a saved editable secret's input blank preserves its current value.

## Account roles and defaults

Jellyport account roles are reusable settings presets, separate from Discord membership roles and administrator authorization. They can include three groups:

| Group | Supported examples |
| --- | --- |
| Permissions | Library access, remote access, downloads, parental controls, and playback/transcoding permissions. Administrator access, disabled state, login providers, passwords, and authentication counters are excluded. |
| Account preferences | Audio/subtitle languages, subtitle mode, autoplay, remembered track selections, library ordering/exclusions, and hiding played items from Latest Media. |
| Home and display preferences | Shared server-backed Home sections and their order, TV layout orientation, library landing pages, episode-image choices, skip intervals, and supported display/sorting preferences. |

To create or revise a role:

1. Open **Account roles**, choose **Create a new role** or an existing saved role, and give it a name.
2. Choose **Copy settings from** an enabled, non-administrator Jellyfin account. A legacy template account is also an eligible source. Click **Copy settings** and review the captured fields and import notes.
3. Save the new role or replace the existing role. The saved snapshot is encrypted and scoped to the linked Jellyfin server. It is independent of the source account; later source-account changes do not alter the role, and the source account is no longer required after saving.
4. To use it for future accounts, select it as the **Default account role** in Settings. New accounts receive its permissions and preferences, including supported home settings. These defaults also apply when a migration creates a new account; Emby preferences are not imported.
5. To update existing accounts, select up to 100 eligible users and click **Assign role**. Each account has one assigned Jellyport role. Assignment alone does not change Jellyfin. Select the setting groups, click **Review changes**, and then **Apply settings** to queue the update.

Existing enabled administrators and template accounts can migrate their own played history through the reviewed **Watch history only** path. Their account settings and credentials remain protected. Reports show identifiable-history matching coverage separately from unresolved backup rows; successful writes with verified readback show **Completed** even when some titles have no match. See [migration capabilities](docs/migration-capabilities.md#troubleshooting-a-migration-review).

Reimporting settings or saving an edited role never automatically updates existing accounts. You can apply only preferences while preserving permissions, or choose another combination. Applying settings preserves passwords, watch history, favorites, and playlists. Administrators, disabled accounts, and the selected legacy template are excluded from update targets. Existing-account migrations preserve their current settings; use the separate role update workflow when you intend to change them.

Application status records the role revision successfully applied to each setting group. **Up to date** means all captured groups were applied successfully; it is not a live comparison with Jellyfin and does not detect later user changes or enforce settings continuously. Refresh roles after a job finishes to see the recorded status. Review Activity for failed or partial updates.

Home preferences are copied into Jellyfin's shared server-backed account settings, so compatible TV/mobile apps can use them too. The snapshot includes all supported returned Home rows, their order, hidden rows, default selections, and horizontal/vertical TV layout. Jellyfin Web and compatible clients decide how to render the shared values. Roles capture a bounded allowlist rather than arbitrary client data; genuinely device-local options such as themes, subtitle styling, and some Next Up controls remain local. Unsupported or unavailable fields are reported during import. Users can subsequently change preferences allowed by their Jellyfin permissions.

For a complete Home update on existing accounts, also select **Account preferences** to copy library order, Home library visibility, Latest Media exclusions, and hiding played items. **Home and display preferences** controls Home rows, TV orientation, and the supported display options.

For roles saved before 0.6.1, copy settings from the source account again and replace the role to capture TV layout and explicit default Home-row selections. Apply **Home and display preferences** to existing assigned accounts, or use the refreshed role for future accounts. Replacing the saved role alone does not push changes.

## Migrate users

The roster shows the last verified sync and how much of each person's history matched. A retry that fails leaves the earlier sync visible. Open the household timeline to see each person's paired accounts, Family status, role and subscription.

Open **Migrate users** to see a saved plan for the entire Emby roster. **Approve & migrate** starts every ready account across all pages, including confirmed links, exact usernames and covered household slots. A full Discord username takes priority over a numbered account. The plan groups work into jobs of up to 100 users in Activity.

Use **Exceptions** to review similar names, display names, protected accounts and missing matches individually. **Skip** saves the decision until you restore it. An unlinked user can migrate without a Discord account. Jellyport checks the accounts again when you approve. Changed matches return for review.

For individual choices, select Emby users and choose **Preview migration**. Review destinations and optional Discord owners together. Jellyport suggests exact Discord usernames, including covered extra accounts such as `alex_2`. Choose another member, skip optional links, or leave an account unlinked. **Start migration** approves the choices shown. Manage subscription changes separately in Memberships.

Migration transfers **played status and favorites**. A confidently matched item played or favorited in Emby gains that flag in Jellyfin. Existing Jellyfin watched items and favorites are kept, including activity recorded after the Emby backup. Source unplayed or non-favorite values never clear destination flags. Favorites also transfer for unwatched items and supported non-playable types such as series and seasons, subject to the configured source adapter’s verified media types. Resume positions, play counts, playback dates, ratings/likes, playlists, profile images and Emby preferences are not migrated. Mid-episode and mid-movie progress is unsupported. New accounts still receive normal Jellyfin role/template defaults and generated passwords.

**Resume migration** restores your encrypted draft after a restart or sign-out. A fresh preview verifies account and server identities and checks saved history for freshness. Previewing a migration reads account details without scanning libraries. History counts, skipped titles and readback appear in Activity after the migration runs. See [migration troubleshooting](docs/migration-capabilities.md#troubleshooting-a-migration-review).

Saved job details are bounded to the first 200 unmatched and 200 ambiguous items per user, with up to 20 candidates for each ambiguous match. Summary counts cover the eligible matching work; these diagnostic limits do not truncate the actual migration. Preview displays deferred statistics rather than presenting unknown counts as zero.

Migration writes only positive `Played` and/or `IsFavorite` flags and leaves the destination item's other personal state untouched. Supported playable movies, episodes, audio, music videos, videos, books, audiobooks and trailers can be matched. Aggregate season/series completion is derived from episode flags rather than copied.

Matching uses provider IDs, series identity with season/episode numbers, and exact file paths with optional prefix mappings. It does not guess from titles. Conflicting metadata and duplicate editions are reported as ambiguous; missing matches are reported as unmatched. Skipped items reduce matching coverage. The migration still completes if all intended writes verify.

New destination accounts receive a generated 12-character password by default, using uppercase letters, lowercase letters and numbers without `0 O o 1 I i l L` or special characters. **Settings → Account defaults → Passwords & messages** lets you choose a length of 12–64 characters and whether to exclude easily confused characters. New accounts receive the configured default role's permissions and preferences. Without a default role, the legacy Jellyfin template supplies policy/configuration. Existing accounts keep their passwords, permissions, preferences and profile images. Disabled accounts are protected. Eligible administrator and template accounts require an individual history-only decision.

During migration, Jobs shows the current account and phase, matched items checked, and items updated. Shared Jellyfin index preparation has its own phase with accepted catalog pages/items and last-page latency. The first build uses sequential 100-item pages with collection collapsing disabled, 100 ms idle between pages, a 30-second page timeout and a 15-minute overall limit. Successful destination indexes are reusable for ten minutes after completion and remain pinned throughout a bulk job. Source migrations serialize their expensive work. Previews perform lightweight validation only. Account mutations also remain serialized; up to four independent destination items within the current account can transfer concurrently. Items already merged in the destination view need no additional history request. Potential detailed updates still refresh that account's destination data immediately before merging, and multiple source entries targeting the same Jellyfin item remain ordered. Each account reads only the relevant candidate IDs through its own permissions; target history is never cached across accounts.

Saved-history reads use local per-user indexes and keep one decrypted projection throughout an active bulk job, including long destination write phases. Jobs remove idle plaintext on completion, failure or cancellation. Played-state matching reuses a destination matching index; oversized ambiguity plans fail rather than guess. See [local performance measurements and limitations](docs/performance-safety.md#local-snapshot-performance). Developers can run `npm run benchmark:snapshots` with synthetic data only; it does not contact either media server. Run `npm run benchmark:destination` for a synthetic 100,000-item, 100-user comparison of destination request counts; its timings do not predict production performance.

Approved live migrations reuse one user-neutral Emby matching catalog across accounts, with personal state excluded. The cache binds the server URL, API key and identity, and normally expires after ten minutes. A job pins its catalog instead of rebuilding it halfway through a bulk move. Each account's state is read live in explicit batches of at most 100 catalog IDs, without recursive enumeration, name sorting or total counts. Played playable items and favorited supported items are retained for migration. Library additions or metadata changes after collection can require another migration.

One shared source governor admits one migration read at a time and leaves at least 500 ms idle after completion. A two-second response, five-second deadline, network/server rejection, or cancellation of an active request opens a five-minute cooldown, extended by a longer bounded server Retry-After hint. Heavy source reads are not automatically retried. Catalogs and account state have incremental item/payload limits; exceeding them fails rather than falling back to the old full per-user crawl. These defaults favor playback protection over bulk speed. A cold shared catalog still performs disk/database work and documented name-sorted pagination; neither live reads nor saved database capture guarantees zero impact. See [the incident analysis, defaults, validation and approval plan](docs/performance-safety.md).

Migration requires Jellyfin's modern partial-field user-data API. If it is unavailable, Jellyport stops without using the legacy watched endpoint, which can alter unrelated dates, counts or progress. Both intended played and favorite flags are independently verified after transfer. Jellyfin controls Next Up from episode state and its own eligibility rules; original watch order and Continue Watching progress are not recreated. See [migration capabilities and limitations](docs/migration-capabilities.md).

### Saved Emby source snapshots

Jellyport can import saved history from Emby's official Backup & Restore plugin. Its isolated helper validates the full backup format and the required database schema, and verifies that the backup belongs to the configured Emby server. A compatible backup remains usable across server and plugin updates. Original backup time controls the 48-hour history limit. Use the [plugin-backup Compose example](examples/compose.plugin-backups.yaml) to mount the backup root read-only on the helper, which produces an encrypted migration projection without opening the live databases. See [plugin setup, supported fields and limitations](docs/emby-plugin-backups.md).

The helper is optional, network-isolated and read-only against its source. Plugin mode mounts only the backup root. The [legacy capture example](examples/compose.snapshots.yaml) instead mounts live database files and selects best-effort `file_copy`; omitting its method keeps `sqlite_online_backup`, which pins a source read transaction and can delay WAL checkpoints. All methods publish an encrypted allowlisted migration projection, keep raw copies in helper-only `/work`, and consume CPU and disk bandwidth. None guarantees zero playback impact; structural validation does not prove an atomic file/plugin backup. See [deployment](docs/docker-deployment.md#optional-local-emby-snapshots--0120) for legacy capture and the plugin guide for backup imports.

Automatic capture/import scheduling is off by default. Plugin-backed web migrations default to saved history, including when the helper is unavailable; an unknown configured source requires an explicit choice. Legacy capture setups default to live reads. A saved preview pins the shown generations. Missing, incompatible, changed or expired history stops the review without switching to a live scan. History expires after 48 hours, measured from the original backup date for plugin imports.

**Settings → Saved history** provides independent daily schedules for the Emby
history import and Jellyfin matching catalog. Both show the saved time/zone, next
run and last attempt/outcome, and share the same progress treatment. They import
completed backups by default. Jellyport can optionally request a fresh native
Jellyfin backup first and clean up its verified Jellyport-created archives afterward
(keep seven is recommended); manual backups remain protected. See
[daily scheduling and recovery](docs/jellyfin-backup-catalog.md#daily-import-scheduling)
for daylight-saving, missed-run, restart and overlap behavior.

Played-state migration can use saved history. It validates current source identity but does not read Emby preferences, images or playlists. Destination access and activity remain live. Existing validated saved projections already retain favorite state and can be reused for played-status and favorite transfer; no new backup import is required solely to enable favorites. Protect the exchange and helper-work directories: the exchange contains encryption material, and raw copies can contain private account data. See [snapshot capabilities and retention](docs/migration-capabilities.md#saved-emby-source-snapshots--0120).

### Map accounts with different usernames

1. Open **User mappings** and choose the source Emby account.
2. Select an existing enabled Jellyfin account, or enter the simplified username for a new account. Selecting an existing account preserves its username and password.
3. With the bot connected, search for the Discord member by username or server nickname and select the result. Jellyport fills in their actual username and Discord ID automatically. Check the actual `@username` when several members have similar names. Advanced details retain a manual username label or ID fallback.
4. Save, then review the migration preview. It shows the source and destination names and any verified Discord recipient.

Mappings are encrypted and scoped to the configured servers. Each source and destination account has one mapping; a verified Discord owner can have a separate mapping for each account slot, from 1 to 3. Choose the slot when mapping secondary accounts, including simplified names. Queued work pins its mapping revision and refuses changed mappings. A created destination is pinned by Jellyfin ID so a replacement account cannot silently receive another user's data. Discord names alone are labels; verified IDs and durable account links drive automation. Saving a mapping does not itself change an account or send a message. The migration preview fixes the recipient for a saved mapping; edit that mapping to choose a different member.

## Manage memberships and access gaps

**Memberships** combines identity review, account access policy, and incoming
subscription events in one workspace:

- **Identity & gaps** lists Discord members, Stripe customers and existing media
  accounts, including people with no media account. Refresh the review, inspect
  suggested associations, select the rows you verified, and approve them in bulk.
  Ambiguous names and conflicting ownership require individual review. Stripe
  statuses and Discord membership are observations, not proof of paid-through access.
- **Accounts & access** saves paid or complimentary allowances. New memberships
  leave **Enable Jellyfin account provisioning** off. An Emby-only or non-media
  member can be managed without creating a Jellyfin account. Enabling the option
  still requires a separate account-change review before provisioning.
- **Events** contains the former Subscriptions queue, with Needs review, Processed
  and All events views. Old Subscriptions bookmarks open this tab.

Approving an identity review confirms only the selected existing accounts. It
never creates accounts, migrates history or changes passwords. Organization roles
are synchronized after approval when configured; a failed role update remains
visible for retry. Existing Stripe links also appear in this review so their media
accounts can be confirmed without recreating the billing link.

Access-gap filters help find active subscription records with no confirmed media
or Discord access, media owners without observed active subscriptions, and Discord
members with no media accounts. Review source freshness and completeness before
acting. A saved **non-media**, **complimentary**, or **approved** exception records
your approval with a private note; it is a review annotation and does not grant,
revoke, or exempt any account from billing automation. Existing Family flags and
complimentary membership policy continue to control their established exemptions.
No gap causes automatic disabling or deletion.

## Create accounts and deliver passwords

Fresh account creation does not require an Emby account, migration, or backup:

1. Open **Create account**. Missing server or account-default requirements appear before creation and can be resolved in an inline setup panel without losing the account draft.
2. Use your saved default account role or fallback Jellyfin template. Previously saved defaults are reused.
3. Enter the username. Leave Discord blank for an independent account, or search for and select its Discord owner to fill in their actual username and ID.
4. Wait for the read-only account/recipient check, resolve any reported requirement, then choose **Create account**. Jellyport rechecks the current prerequisites, queues creation, applies your saved defaults, and generates a secure password.
5. Open the resulting operation to reveal the credentials once, or check the private Discord delivery result when you selected a recipient.

Under **Users**, manually flag a family account or review and link its owner. Accounts without a confirmed Discord owner are never assumed to be paid or family accounts and are not automatically disabled. For a non-paying Discord member whose entire account allowance should be administrator managed, choose **Resolve recipient access here** in the creation flow to save complimentary access without leaving the draft. Confirming an existing media account’s Discord owner is independent of billing. The same Discord member picker is available in migration previews and incomplete-account recovery. Numeric IDs remain available under Advanced details when needed. Jellyport uses the actual username (`member.user.username`), rather than a server nickname or display name.

Member search matches username and server-nickname prefixes. Results show the actual `@username`, display name, and server nickname so you can select the correct person. It does not guess ownership from a similar name or search by display name. Searches start when you interact with the picker; opening a bulk preview does not query Discord for every user. Member search does not require an extra privileged Gateway intent.

For a newly created first Discord link, a primary account's username must match the member's current Discord username exactly unless an administrator has saved a mapping with that verified Discord ID. An administrator can also select an existing Emby or Jellyfin account by its ID under **Users → Manage → Discord owner**, including an account with a different name. This explicit association preserves its password, policy, preferences, and personal data; it does not perform a migration or re-enable the account. Additional accounts use the owner's numbered account slots, or their approved mappings. For mapped existing Emby members, use migration or the membership provisioning workflow so their approved destination names and history are used. Jellyport does not guess ownership from similar names or rename accounts automatically.

When a recipient is selected, account provisioning stores the Discord user ID and Jellyfin account ID as a durable link. Membership actions use this link even if the member later changes their Discord username.

### Clone and rename Jellyfin accounts

From **Users → Manage → Clone account**, select an enabled Jellyfin account and
enter 1–10 new usernames. Review the proposed copies before creating them.
Cloning copies supported permissions (including parental and library restrictions),
account playback and shared Home preferences, and played flags. It preserves the
source account and gives each copy its own generated password and independent
future history. The **Family** choice starts with the source flag; it can be
changed before creation. Discord ownership and paid account allowances are not
inherited. Unsupported permissions stop cloning rather than relaxing restrictions.

For a shared Kids account, finish its Emby migration first, make two copies, then
use **Users → Manage → Rename account** for the original. Renaming keeps its account
ID, password, settings and history. Reveal any pending credentials first. Existing
local ownership, mappings and roles follow the verified account ID; legacy records
without a verified server binding require a saved user mapping first. Administrator
and template accounts remain protected from cloning and renaming.

Review does not scan history. Accepted cloning reads the source's currently played
playable items once for the whole job, creates accounts serially and verifies the
new flags through each account's actual access. It needs no Emby or Jellyfin backup.
New accounts remain disabled until their copied settings are verified. Retrieve
their one-time credentials from the Activity report. Resume positions, counts,
timestamps, favorites, playlists, avatars, sessions and client-specific preferences
are outside the copy. See [cloning limits](docs/migration-capabilities.md#jellyfin-account-cloning--0250).

Incomplete copies retain a safety journal and cannot use ordinary recovery that
would replace their restrictions with the default account settings. Inspect them
in Jellyfin before repairing or deleting them. A fresh reviewed copy must use a
new username; Jellyport keeps the incomplete identity journal rather than guessing
that a deleted or replaced account is safe to adopt.
For an uncertain rename, reopen **Rename Jellyfin account** to inspect the pinned
old and new names. **Confirm previous rename** reconciles a verified rename without
sending another update. If it has not applied, complete the intended rename in
Jellyfin first; Jellyport does not blindly repeat an uncertain write.

### Paid, complimentary, and independent access

**Memberships** has two access policies. Subscription-managed members follow your reviewed or automatic MEE6/Discord membership events. Complimentary members have an administrator-controlled allowance of 1–3 accounts. Subscription cancellations, expiry, missing subscriber roles, and leaving Discord never revoke complimentary media access. The recipient must still be a current human member of the configured Discord server for bot commands or credential delivery; leaving Discord does not disable their media accounts.

**Save access policy** records the selected policy and allowance without creating, disabling, enabling, or changing a media account. Complimentary policy applies to the Discord owner's whole allowance; the separate **Family account** flag described below applies to one selected account. **Review membership update** shows account names and access changes; confirming queues creation, migration, or restoration of entitled slots and disables eligible extras outside the reviewed allowance. The read-only preflight shows current requirements before confirmation. Final acceptance saves the reviewed policy, adopted account links, and queued work atomically; a rejected acceptance leaves no partial policy or link changes. Already confirmed owners are reused, including differently named accounts, without requiring another user mapping. Inactive subscriptions and enrollment holds remain protected.

Independent accounts have no Discord owner and remain administrator managed. Create them with Discord blank, or migrate their Emby data without selecting a Discord recipient. Each account keeps its own history and password. Paid membership management requires a verified Discord ID. Accounts with neither a confirmed Discord owner nor a manually saved family flag appear in the **Users** review banner and **Needs review** filter; they are never automatically disabled. Review them by assigning a family flag or linking their verified Discord owner. There is no requirement to invent a Discord identity for children or family members.

### Family flags, private owner notes, and manual access

Start with **Users**, find the person or media account, and open **Manage**. The account workspace keeps the selected server and account while switching between **Account access**, **Discord owner**, and **Family & notes**. Enabling/disabling, Family flags, cloning, and renaming do not require a Discord or Stripe mapping. Missing links matter only for tasks that need ownership or delivery, and can be confirmed within that task. The prerequisite panel opens setup locally and returns to the same draft; it does not change the task URL. If one media source is unavailable, healthy-source accounts remain visible, while actions still enforce their authentication and server requirements.

In **Users → Family and owner notes**, select the actual Emby or Jellyfin account and manually check **Family account**. This flag belongs to that selected media account ID, not the entire Discord member or another account with the same name. It protects a flagged Jellyfin account from subscription and tier access changes, including previously pending billing changes. Saving the flag does not enable an already disabled account, and removing it does not disable the account. Flagging an Emby source does not automatically flag its Jellyfin destination after migration; review and flag the destination separately when needed.

The same form stores an optional **Owner name** of up to 120 characters and **Private owner notes** of up to 2,000 characters. These annotations are visible only to Jellyport administrators, stored encrypted in Jellyport's local database, and never sent to Discord or either media server. Profiles are scoped to the selected account ID, server URL, and paired Jellyfin server identity rather than usernames. The upgrade adds this data without resetting existing accounts or inferring family flags from old records.

Use **Users → Manage → Account access** to enable or disable a linked household across its Emby and Jellyfin accounts. When a lower subscription tier excludes slots, the enable dialog lists the accounts the allowance covers and lets you enable those accounts together. For accounts without a confirmed owner, choose the individual media account. Changing access preserves passwords, history, favorites, playlists, and preferences. Delete accounts directly on their media server if needed. Accounts without Discord use the web app's one-time credential reveal.

### Organize users and Discord roles

The **Users** directory searches media and Discord usernames and filters by server presence and access policy. Same-name accounts can appear together for display without establishing ownership. Open **Manage → Discord owner** to confirm an existing Emby or Jellyfin account and its owner inline, independently of billing. Confirmed ownership is reused for organization tags and membership account planning; paid or complimentary policy is managed separately. Custom migration destinations and advanced mapping corrections remain available in their reviewed workflows.

Discord organization is optional and starts with manual review. Create informational `Emby` and `Jellyfin` roles in Discord once; Jellyport does not automatically create missing roles. Under **Users → Discord organization roles**, select those existing roles from the bot's server; individual role IDs do not need to be entered. Roles must have no server permissions and be below the bot's highest role. Use dedicated tag roles that are not referenced by channel permission overwrites; Jellyport checks guild-level role permissions, not channel overwrites. The bot needs Manage Roles in addition to its normal channel permissions. If it lacks this permission, **Users → Update bot permissions** opens the server-generated invite with Manage Roles requested, allowing you to update the installation before selecting roles. After organization roles are configured, the generated invite URL includes Manage Roles for inviting or updating the bot.

By default, roles reflect every server an owner has accounts on: Emby owners receive the Emby role, Jellyfin owners receive the Jellyfin role, and owners with accounts on both servers receive both. Use informational role names such as `Emby` and `Jellyfin`. Check **Reserve the Emby role for owners who have only Emby accounts** if you prefer the Emby role to identify Emby-only owners instead. Tags reflect account existence, including disabled accounts; they do not establish billing eligibility or grant media access. Other Discord roles, including subscriber roles, are preserved.

If an existing deployment has already saved the exclusive Emby-only option, uncheck **Reserve the Emby role for owners who have only Emby accounts**, select **Save organization settings**, then preview and apply the role changes to use both roles.

Save the organization settings and use **Preview role changes** before applying. A preview expires after five minutes, can be applied once, and is rejected if its configuration or reviewed account associations have changed. Optional automatic synchronization checks every five minutes. Unlinked accounts and members confirmed to have left Discord are skipped; saved media ownership and access are retained. Missing media API credentials, unavailable servers, or failed Discord checks stop synchronization instead of treating unavailable account data as an empty server and removing roles.

### One membership with several accounts

Use **Memberships** to select a Discord member and review their account allowance. The default tiers are:

| Membership | Accounts | Example new usernames |
| --- | --- | --- |
| Sloop | 1 | `Jim` |
| Brigantine | 2 | `Jim`, `Jim_2` |
| Galleon | 3 | `Jim`, `Jim_2`, `Jim_3` |

Each slot is a separate Jellyfin account with its own password and personal data, owned by the same verified Discord ID. New credentials are sent privately to that Discord member. New accounts receive the configured default account role or legacy template. Existing linked accounts keep their passwords, history, favorites, playlists, and preferences.

An upgrade fills the missing entitled slots, migrating exact matching Emby accounts or approved slot mappings before creating fresh accounts. Existing unrelated Jellyfin usernames are not claimed automatically. A downgrade disables eligible slots outside the new allowance and keeps their data. Upgrading later restores those same accounts if Jellyport disabled them. For subscription-managed members, applying a cancellation or expiry event disables eligible linked slots; no account is deleted. Manually flagged Family accounts and complimentary members are exempt from these billing actions. Accounts disabled independently by an administrator require review instead of automatic re-enabling.

Tier names, exact trusted MEE6 plan names, and account limits are configurable in Settings. Each tier supports 1–3 accounts. Subscription plan names are matched exactly apart from capitalization and surrounding whitespace; unknown plans remain for review. A role-only event has no billing tier, so it preserves a saved tier or uses an initial one-account tier for a new member. If no one-account tier is configured, select a tier explicitly. Membership tiers control account counts; Jellyport account roles remain independent permission and preference presets.

Existing installations retain their data and primary account links when updating. Saved links and mappings become slot 1; an update alone does not create extra accounts. Review a member's tier under **Memberships** to add or change their allowance.

New passwords are encrypted and retained for up to 24 hours. After the job finishes, the web app offers a one-time reveal. Successful Discord delivery removes the stored credential record immediately. If delivery fails, the record remains available for reveal until expiration.

New credential DMs have a separate encrypted delivery record. **Activity → operation details → View bot messages** shows the recipient, account and delivery outcome. **Settings → Discord → Messages** controls delivery history retention (30 days by default; zero keeps it until activity deletion). For undelivered credentials, use **Reveal new credentials** in the operation. If the response is lost, the same signed-in session can retry within 90 seconds, until the receipt is dismissed or expires.

**Settings → Account defaults → Account naming** configures primary and additional account formats, with optional literal legacy formats for matching. Defaults remain `username`, `username_2`, and `username_3`. A migration review can suggest the same verified Discord owner for numbered accounts; accepting confirms their separate account slots and sends each new password to that owner. An active allowance must cover those slots. Each account retains its own history and password. Exact Discord usernames and approved mappings take precedence, and saving naming formats never renames an existing account.

Differently named accounts can share an owner too. In the migration review, select the same Discord member for each account and choose distinct **Membership account slot** values (1, 2, or 3). The wizard checks that owner's membership and displays the tier and allowance. With Stripe selected, an approved customer identity link and mapped price let it verify the current paid subscription and assign its allowance when you start, even if the owner has no Jellyport membership record yet. Billing automation can remain off. Saved complimentary policies and access holds are preserved; missing or uncertain billing links are explained inline. Starting confirms ownership without renaming accounts or combining their histories. Each newly generated login goes to that owner; existing passwords stay unchanged. Saved owners and slots remain locked; change those through their explicit identity or mapping review first.

Customize the plain-text account message under **Settings → Account defaults → Passwords & messages** using `{username}`, `{password}` and `{server_url}`; all three are required. The editor previews fictional credentials and supports line breaks. The same message is available for copying in the one-time reveal and private Discord delivery. Each new account captures its message from the job's settings, so later edits do not change a retained message. Message and password settings apply to future account creation; they do not reset existing passwords. Messages are bounded to fit Discord, and mentions are disabled. Older retained credentials remain recoverable with the default message.

Credential DMs contain the server URL, username, and plaintext password for the selected recipient. Command replies show only private job status. Users can change their password in Jellyfin after signing in.

If a creation times out or stops before initialization finishes, inspect Jellyfin and the recorded job before retrying. The recovery workflow first inspects an exact target account; recovery can reset its password and apply the configured provisioning defaults only when Jellyport tracks it as an incomplete creation. It preserves watched history and refuses protected or unrelated accounts.

For an incomplete numbered account, inspect its exact username and select the same Discord owner for recovery. Jellyport checks the account slot against the member's active allowance before resetting a password or linking the account. Recovery cannot claim another member's account or reactivate a slot outside the current tier.

<a id="clear-activity-and-reports"></a>

## Delete activity and reports

Open **Activity → Delete activity…** to review finished operations from all history or the current Activity filters. The manual review defaults to **Any time**, including recent **Failed** and **Needs review** reports. You can restrict it to records older than 7, 30, or 90 days before confirming the displayed count. The finish date is used when available, otherwise the last update or creation date. The selection stays fixed while the confirmation is open. Each finished Activity row also has a **Delete** button for a single report; the same review is available from its details under **Delete report…**.

Deletion permanently removes Jellyport's selected activity records and migration reports. It does not undo migrations or change accounts, permissions, passwords, or watch history on either media server. Running, queued, or still-finalizing operations are protected, as are reports needed for unexpired credential delivery, uncertain account recovery, or an in-progress subscription action. The result shows how many were deleted and why others were kept. Up to 1,000 reports can be deleted in one request; narrow larger selections by age or filters.

Account and playlist recovery journals, identity links, membership records, and subscription deduplication remain intact. A subscription whose report was deleted keeps its event status and displays **Report deleted** instead of a broken report link. Existing backups are unchanged. SQLite can reuse space freed by cleanup, although the database file may not immediately shrink.

For automatic cleanup, open **Settings → Activity**, enable retention, and choose how many days to keep reports (1–3,650 days; 30 is suggested). This saves independently from connection and account settings. Automatic cleanup is disabled by default, including after upgrading an existing installation. Once enabled, Jellyport checks every minute and considers up to 100 old finished reports per tick, using the same date preference and protections as manual cleanup. Ambiguous or malformed timestamps are kept for manual review. Failed and Needs review reports are eligible once old enough; protected reports stay until their delivery or recovery requirement is resolved. Large backlogs drain gradually, and protected records do not block later eligible reports. Disabling retention stops future automatic cleanup; it does not restore removed reports. The settings panel shows aggregate results from the latest check since app startup. Cleanup uses Jellyport's local database and makes no media-server requests.

## Optional Discord and membership automation

Follow [Discord setup](docs/discord-setup.md) to configure the bot, command permissions, trusted MEE6 announcement source, and optional membership role events.

```text
/jellyport create user:@jlogan35
/jellyport create user:@jlogan35 tier:brigantine
/jellyport migrate user:@jlogan35 emby_username:jlogan35
/jellyport status job_id:YOUR_JOB_ID
```

Recognized events appear in the subscription review queue. Apply or ignore them as an administrator. An unresolved username remains for review and cannot automatically change an account; use a verified manual account action instead.

Automatic provisioning and automatic disabling are separate switches, both off by default. Subscription events first update the resolved account allowance; new memberships normally keep Jellyfin provisioning off. For members explicitly opted into Jellyfin, provisioning fills the included slots using exact matching Emby accounts or approved slot mappings when available and creating fresh accounts otherwise. Opted-out members retain their existing account links without creating missing Jellyfin slots. Automatic tier downgrades require both switches; with only automatic provisioning enabled, downgrades remain for review. Manually approving a tier update applies its access changes regardless of those switches. An existing Jellyfin account without a Discord link requires an explicit **Users → Manage → Discord owner** association or an admin-approved migration before subscription automation can manage it. A member with multiple saved Emby mappings must specify `emby_username` when using `/jellyport migrate`.

For a gradual Jellyfin cutover, enable **Settings → Automation → Membership automation → Create Jellyfin accounts for new subscribers** together with **Automatically provision subscribed members**. A fresh trusted MEE6 signup for a known tier can then create the new Discord member's Jellyfin allowance and DM each account's login details. Sloop creates one account, Brigantine two, and Galleon three, according to your configured tier limits. This policy creates no Emby access and performs no history migration. Existing Discord members, memberships, approved media owners and Emby accounts remain on the explicit opt-in path. The saved cutoff, freshness checks and legacy protections are explained under [new-subscriber onboarding](docs/discord-setup.md#new-subscriber-jellyfin-onboarding).

Cancellation announcements default to review because cancellation can happen before paid access expires. For subscription-managed members, role removal or departure is treated as expiry; linked memberships are checked on startup/reconnect and every five minutes when role events are enabled. With automatic provisioning also enabled, reconciliation scans current active-role members for unlinked subscribers, including members who joined during downtime. Newly discovered subscribers receive entitlement records without Jellyfin accounts; missing slots are filled only after explicit Jellyfin opt-in. Immediate disabling on cancellation is an explicit additional option. An applied cancellation remains a hold until a fresh subscription or role-add event, or a manual membership update; routine reconciliation cannot undo it. Jellyport has no direct MEE6 billing API integration or paid-through date tracking.

Subscription lifecycle actions apply only to subscription-managed members and disable eligible accounts rather than deleting them. Manually flagged Family accounts, complimentary members, and accounts without a confirmed Discord owner are exempt. Passwords and watched history are preserved. Returning members can regain access to accounts that Jellyport disabled; accounts disabled independently by an administrator are not automatically re-enabled.

### Private administrator messages

All administrator slash-command replies are ephemeral, visible only to the person who ran the command. Optional background alerts send job outcomes and subscription events needing review to one selected administrator by DM. Run `/jellyport alerts action:enable` in your Discord server to register yourself without entering an ID. Jellyport rechecks your administrator access and tests DM delivery before enabling alerts; they are off by default. Another authorized administrator can replace the recipient only after their own test DM succeeds.

Use `/jellyport alerts action:status`, `action:test`, or `action:disable` to check delivery, send yourself a test, or stop your alerts. A test does not change the recipient or retry timing. Failed notices retry after one minute, then every five minutes; the selected administrator can run **enable** again to retest delivery and reset the delay while preserving pending notices. **Settings → Discord → Private alerts & commands** shows the current recipient, pending count, last delivery, and delivery error. Web administrators can refresh that status or stop administrator DMs after reviewing the current recipient. Failed DMs never fall back to a shared channel.

Enabling starts with future changes rather than sending existing job history or review items. Job outcomes and pending or failed subscription events are included; unlinked users and organization-role synchronization errors still need review in the web app.

Alerts contain summaries rather than affected users' names, credentials, private owner notes, internal URLs, or raw error details. Open Jellyport for the full review. Credential DMs remain separate and go only to the selected account owner. Background notifications use DMs because [Discord interaction tokens expire after 15 minutes](https://docs.discord.com/developers/interactions/receiving-and-responding#followup-messages); DMs are private from other server members, but Discord handles them and [text messages are not end-to-end encrypted](https://discord.com/blog/every-voice-and-video-call-on-discord-is-now-end-to-end-encrypted). See [Discord setup](docs/discord-setup.md#private-administrator-alerts) for the commands and delivery requirements.

### Planned automation improvements

The most useful next steps for reducing administrator input are:

1. **More role and channel pickers:** extend the existing organization-role selectors to subscription/admin roles and announcement channels during setup.
2. **An exception dashboard:** bring unresolved identities, failed credential delivery, interrupted jobs, and membership-check failures into one actionable queue.
3. **Scheduled migration catch-up:** repeat the merge for selected linked users until their move is complete, preserving newer Jellyfin activity.
4. **Tier-specific settings and grace periods:** extend account-count tiers with saved account-role selection and configurable payment grace periods.

These are future features. **Settings → Stripe** now supports restricted-key, read-only subscription synchronization and reviewed Stripe customer-to-Discord links, including explicit identity candidates from available Checkout fields and MEE6 identity hints. Optional polling refreshes every fifteen minutes. It remains review-only by default. Invoices Read is required for migration membership verification even with automatic account actions off. Optional [invoice-backed billing automation](docs/stripe-automation.md) adds verified paid access decisions and future-subscriber creation after explicit activation. The independent [subscriber-role cleanup backstop](docs/stripe-automation.md#subscriber-role-cleanup-backstop) can remove selected Discord roles left behind after verified expiry while MEE6 continues assigning roles. It preserves approved exceptions and does not require media-account automation. See [Stripe connection and MEE6 identity announcements](docs/discord-setup.md#mee6-and-stripe-access) for the six required Read permissions and setup steps. A documented public MEE6 billing API has not been identified; API visibility of the Discord relationship still needs verification for each connected account.

## Data and backups

The repository's default `compose.yaml` stores application data in the `jellyport-data` named volume mounted at `/data`. The Portainer examples instead use your chosen host bind directory. Both contain `jellyport.db`, SQLite journal files when present, and `secret.key`. Server secrets, retained passwords, account roles, role assignments, membership entitlement records, and Stripe connection, billing observations and identity links are encrypted; audit records, usernames, media-account links, and job summaries are stored as ordinary database records. The encryption key is stored beside the database, so protect the entire volume or directory and its backups.

Stop the service before copying its data, and use a new destination directory for each backup:

```sh
docker compose stop jellyport
docker compose cp jellyport:/data ./jellyport-backup
docker compose start jellyport
```

Restore the database and `secret.key` together while the service is stopped. Without the original key, saved secrets cannot be decrypted. Keep the volume when rebuilding or upgrading. The saved Jellyfin pairing is part of this data directory.

New jobs persist their requests and an encrypted settings snapshot before execution. Jobs that have never started can resume after a restart. Running jobs are marked interrupted for review and are not silently replayed: a remote creation or policy change may already have succeeded. Rerunning a reviewed migration merges remaining data without resetting ordinary existing accounts.

Item counters and other observational progress are checkpointed periodically rather than after every item, so the last saved count can lag a sudden stop. This is progress reporting, not an automatic per-item resume cursor. The account uncertainty record is saved before sending the create request, closing the crash window before its result is recorded. Keep the interrupted job for review, then rerun the approved merge for the affected account; do not assume that every unsaved progress increment represents an unapplied change.

### Upgrading from the Python version

Keep the same Compose project name, `jellyport-data` volume, and `.env`. Back up the stopped service as described above, pull the updated repository, then run `docker compose up -d --build`. The Node application reads the original SQLite schema and Fernet-encrypted records using the existing `secret.key`; no Python runtime or export/import step is required. It adds the queued-job table on startup. Old queued/running jobs lack a durable execution record and are marked interrupted for review. Settings, credentials within their retention period, account links, and audit history remain available.

Do not run both versions against the same volume. Keep your pre-upgrade backup if you need to roll back, and restore it while the service is stopped.

### Upgrading from shared-password sign-in

Keep the same data mount and back it up before updating the image. On the first visit after upgrading, complete the setup wizard with a pre-created Jellyfin API key, then sign in with your Jellyfin administrator account. If a Jellyfin URL is already saved, the wizard keeps that server address fixed. Existing accounts, jobs, links, and settings remain in the data directory. Remove `JELLYPORT_ADMIN_PASSWORD` from your stack configuration if present; it is ignored. Installations already paired with Jellyfin keep their existing background key and normal Jellyfin sign-in; the change to manual key setup does not require resetting or deleting data.

## Development and local demo

Use Node.js 24.15.0 or newer within the Node 24 release line, as specified by `package.json`. Install the pinned lockfile:

```sh
npm ci
```

For an isolated demo, start the API below and run `npm run dev:ui` in a second terminal. Open `http://127.0.0.1:5173`:

```sh
JELLYPORT_DEMO=true \
JELLYPORT_DATA_DIR=/tmp/jellyport-demo \
JELLYPORT_SECURE_COOKIE=false \
HOST=127.0.0.1 npm run dev
```

Sign in with `admin` / `demo-jellyport`. The demo simulates Emby, Jellyfin, Discord and Stripe locally. It refuses production data directories. See [the two onboarding scenarios](docs/flow-actions.md) for reproducible action counts. See [development procedures](docs/development.md) for entrypoints, proportional checks, evidence reuse, release gates and resumption. `npm run build` already includes typechecking; `npm start` requires that build.

## API

The browser uses authenticated session cookies. Mutating API requests require the session's `X-CSRF-Token`; get an anonymous session from `GET /api/session` before calling `POST /api/login` with a Jellyfin `username` and `password`. First-run setup uses the same CSRF protection and validates a pre-created Jellyfin API key and the server identity before pairing. With secure cookies enabled on an unpaired installation, qualifying local setup requests use a separate HttpOnly, SameSite Strict cookie scoped to `/api`, without the Secure attribute. It is accepted only for setup and is cleared when pairing finishes. Setup does not establish an administrator session; a separate Jellyfin administrator sign-in is required. Ordinary session cookies retain the configured Secure setting. Jellyfin access tokens and API keys are not returned to the browser. `/health` is unauthenticated. There is no public subscription webhook endpoint.

| Operation | Endpoint |
| --- | --- |
| Read or update configuration | `GET` / `PUT /api/settings` |
| Connect Jellyfin and complete first-run setup | `GET /api/setup`, `POST /api/setup/connect`, `POST /api/setup/complete` |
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
| Start background migration history review | `POST /api/migrations/preview` (202 Accepted) |
| Poll or cancel an owned history review | `GET` / `DELETE /api/migrations/preview/{id}` |
| Queue a reviewed migration | `POST /api/migrations` |
| Create a new account | `POST /api/accounts` |
| Read managed memberships or provision a member's account allowance | `GET /api/memberships`, `POST /api/memberships/provision` |
| Save a paid or complimentary access policy without media account changes | `POST /api/memberships/access` |
| Discover safe Discord organization roles | `GET /api/discord/tag-roles` |
| Read Stripe status and private cleanup reports | `GET /api/stripe/status` |
| Discover selectable subscriber roles for cleanup | `GET /api/stripe/cleanup-roles` |
| Configure Stripe connection, billing or role cleanup with revision checks | `POST /api/stripe/config` |
| Preview or apply Discord organization role changes | `POST /api/discord/tags/preview`, `POST /api/discord/tags/apply` |
| Inspect or recover an incomplete creation | `GET /api/accounts/recovery`, `POST /api/accounts/recover` |
| List or inspect jobs | `GET /api/jobs`, `GET /api/jobs/{job_id}` |
| Cancel queued or running work and preserve applied changes | `POST /api/jobs/{job_id}/cancel` |
| Delete reviewed finished activity and migration reports locally | `POST /api/jobs/cleanup` with `{"job_ids":["JOB_ID"]}` |
| Inspect or configure automatic report retention | `GET /api/jobs/retention`, `PUT /api/jobs/retention` with `{"retention_days":30}` (`0` disables) |
| Consume retained credentials | `POST /api/jobs/{job_id}/credentials` |
| Review, apply, or ignore membership events | `GET /api/subscriptions`, `POST /api/subscriptions/{event_id}/apply`, `POST /api/subscriptions/{event_id}/ignore` |

Both migration POST endpoints default new requests to `migration_scope: "played_favorites"`. That scope transfers only positive played and favorite flags. Explicit `"watched_only"` keeps played-only transfer; the legacy `"complete"` value is accepted but normalized to `"watched_only"` and does not restore broader personal-data migration. Unknown and non-string values are rejected. For example, start a review with `{"source_user_ids":["EMBY_USER_ID"],"migration_scope":"played_favorites"}` and use that reviewed scope when queuing it. Older persisted jobs and approvals retain their original played-only scope; prepare a fresh migration to include favorites.

`POST /api/migrations/preview` returns `{id, status, progress}` immediately. Poll its ID for `status: "running"`, `"ready"`, or `"failed"`; `progress` contains completed user count `processed` and selected user count `total`. A ready response includes `preview: {users, mode, migration_scope}`, and a failed response includes a sanitized `error`. All review users have `history_deferred: true` and `stats: null`; clients must not treat those unknown counts as zero. The browser polls once per second. Polling requires the same currently authorized administrator session; canceling also requires its CSRF token. Expired, cleared, or another session's IDs return 404. Tasks remain in memory, with at most two running and sixteen retained tasks; previews never launch catalog or history scans. Persistent jobs have a separate cancel route: queued cancellation removes the encrypted request, and active cancellation preserves applied changes and requires review before rerunning.

API contracts were checked against [Emby API-key authentication](https://dev.emby.media/doc/restapi/API-Key-Authentication.html), [Emby user items](https://dev.emby.media/reference/RestAPI/ItemsService/getUsersByUseridItems.html), and Jellyfin's [user controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/UserController.cs) and [playstate controller](https://github.com/jellyfin/jellyfin/blob/master/Jellyfin.Api/Controllers/PlaystateController.cs). Run a migration preview and test one account on your server versions before a bulk migration.
