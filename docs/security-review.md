# Security review — 8 October 2026

This is a dated review record with versioned follow-ups. Test counts and advisory
findings retain the dates and inputs of those checks; they are not current scan
results. Current verification and publication procedures are in
[development](development.md).

For paid signups, see [private onboarding with MEE6 tier roles](discord-onboarding.md). The paid tier, Verified Crewmember and Blackbeard ToS must all be present in the same Discord server.

The current migration scope is played and favorite flags only. It uses modern
partial-field positive writes and independent flag readback, preserving unrelated
destination values. Resume, counts, dates, ratings, playlists, Emby preferences and
images are not transferred. New requests default to this limited scope; explicit
legacy played-only requests and already-approved jobs keep their original scope.
Legacy `complete` requests normalize to played-only, and legacy watched endpoints
are not used. Older versioned sections below describe historical behavior and their
original review evidence.

This review covers Jellyport's TypeScript server, React interface, Jellyfin authentication and first-run setup, persistence, account and Discord ownership checks, Docker configuration, dependencies, and GitHub release workflows. It includes the hardening changes described below.

The work consists of ordinary code review, defensive regression tests with synthetic data, and passive dependency, image, secret, and workflow checks. Tests use application injection and controlled local fixtures. No deployed NAS, real media-server accounts, Discord guild, MEE6 membership, Stripe account, or Portainer instance was targeted. Dependency registries, image registries, and public security advisories were consulted for passive checks. This is a focused review, not an independent penetration-test certification or a guarantee that every vulnerability has been found.

## Trust and data model

- An enabled Jellyfin administrator is trusted to control the whole Jellyport installation, including viewing migration results, changing integrations, creating accounts, and requesting generated credentials. Jellyport does not provide separate operator roles or tenant isolation.
- First pairing trusts the operator on the local network. It requires both a private or loopback connection source and a local request hostname. The first qualifying visitor can select the Jellyfin server and supply a valid privileged API key created in its administrator dashboard. Pairing does not grant a Jellyport administrator session; a separate sign-in with an enabled Jellyfin administrator account is required. Complete setup before making Jellyport reachable by untrusted users. A permitted public reverse-proxy hostname cannot perform first pairing; a proxy must preserve the incoming Host header and must not expose setup through a rewritten local hostname.
- After pairing, the authentication server's URL and identity are bound separately from editable integration settings. Interactive sessions are checked against the bound Jellyfin server and its current administrator policy. Background work uses the separately supplied privileged API key, which remains valid until manually revoked on Jellyfin. Jellyport does not create, delete, or revoke API keys.
- Jellyfin passwords are used only for ordinary administrator sign-in and are not persisted by Jellyport. First-run pairing uses a pre-created API key instead of an administrator password. The pending key remains in server memory until setup completion, when it is saved encrypted. Interactive access tokens remain on the server. The browser receives an opaque session cookie and a CSRF token; Jellyfin access tokens and API keys are never returned in responses or saved in browser storage.
- Saved API keys, bot tokens, queued settings snapshots, and retained generated passwords are encrypted. The encryption key, `secret.key`, resides beside `jellyport.db`. Anyone who can read both files or their backups can decrypt those secrets. Restrict access to the host, data mount, and backups; encryption does not protect against a compromised host or a compromised Jellyport administrator session.
- Optional Emby migration snapshots are retained encrypted in a private exchange directory containing their encryption material. Anyone able to read both can recover the allowlisted media metadata and personal history. Raw library/users databases, WAL copies and temporary projections remain exclusively in the network-isolated helper's private `/work` mount. A raw `library.db` can contain unrelated integration data, and the file-copy method's raw `users.db` can contain sensitive account configuration or credential material. Only required user ID/GUID mappings are derived from the user database. The helper builds a new database from allowlisted `MediaItems` and `UserDatas` columns and supported metadata fields; sync jobs/targets, other native tables, unused columns and arbitrary payloads are excluded before encryption/publication. The web/API container receives only that projection, never raw databases or source/work mounts. `authentication.db`, `-shm` and unrelated configuration are not copied. Authenticated reads temporarily decrypt the projection. Active bulk jobs retain one private projection per generation until completion, failure or cancellation; standalone previews keep a short idle cache of up to a minute. Failed removals remain tracked and block new decryptions until cleanup succeeds. Cleanup does not guarantee forensic erasure or remove copies from host backups. Read-only mounting prevents source writes, but the helper can read other source-directory files allowed by its UID/GID, so keep that mount confined to the smallest actual database directory.
- The database is not fully encrypted. Account names, Discord account links, subscription events, and job metadata are readable to a database reader. Watch-history-derived results and watched-media titles in job metadata are also readable; secret-field encryption does not protect the watch history stored on the linked media servers. Deleting an expired credential does not erase earlier backups or guarantee forensic removal from SQLite storage.
- Plain HTTP exposes API keys, passwords, session cookies, and user data to parties able to observe the network path. Use HTTPS or a trusted encrypted network for browser access and protect Jellyport's connections to Jellyfin and Emby as well. Set `JELLYPORT_SECURE_COOKIE=true` when browser access uses HTTPS. A Secure cookie alone does not encrypt an HTTP connection.
- Local pairing has a separate setup-only cookie so `JELLYPORT_SECURE_COOKIE=true` can be configured before deployment. It is HttpOnly, SameSite Strict, host-only, scoped to `/api`, and intentionally lacks Secure so the private HTTP wizard can use it. Server-side checks accept it only while unpaired, for qualifying local setup requests; it never authorizes login or protected administration. Pairing completion clears the setup cookie and returns an anonymous session. Ordinary session cookies retain the configured Secure attribute, so an HTTPS deployment signs in through its HTTPS address. The path limits where browsers send the cookie; authorization comes from the server-side scope and pairing checks.

## Plugin-backup import follow-up — 0.14.0

The isolated helper can read the verified Emby Backup & Restore full-backup
layout through a backup-only mount. It never opens live SQLite or reads
authentication databases. It validates fixed paths, source server/user binding,
known versions, original backup age, file stability and private integrity/schema
checks before publishing the same encrypted allowlisted projection. Dated
database-only folders without an independently verified server binding are not
accepted. Manifest values and filenames are never executed or used as paths.

Original backup time controls freshness; imports cannot renew old history or
accumulate duplicate retained generations, except for a one-time capability upgrade
which keeps pinned legacy generations valid. Decrypted bulk-job files remain
private and are released when the job ends; failed removals stay tracked and
block further decryptions until cleanup succeeds. Unmapped/unresolved orphan history and
invalid display/resume fields produce aggregate diagnostics, with no personal
values in those messages. Cosmetic display errors never relax identity matching.
Only known schema variants and enforced unique keys are accepted.

Version 0.17.1 can include an adapter-owned numeric orphan-key-to-current-item
mapping derived from exact, unique native Emby GUID identities. Raw history-key
strings and media GUIDs remain helper-private and are not published. Recovered
flags still require ordinary identity matching and fresh destination access checks;
untyped numeric/provider-like keys remain unresolved. No cross-server GUID equality
or absence from an account's accessible libraries is treated as proof of identity
or deletion. [Recovery limits](emby-plugin-backups.md#orphan-played-history--0171)

The plugin updates its full folder in place and provides no documented atomic
completion contract. Its restore flag, settling period, stable files and
integrity checks are evidence rather than a completeness guarantee. Raw backups
remain sensitive and must not be mounted in the web container. Validation used
private copies and fake destination clients; no production API writes or
deployments were performed, and no real backup data enters fixtures or commits.

## Reviewed member associations — 0.27.0

The combined Memberships review inventories human Discord members, existing
media accounts and cached Stripe observations without enumerating media catalogs
or reading playback history. Automatic suggestions require exact current
usernames or approved identities. Accounts with conflicting ownership cannot be
claimed. The administrator explicitly confirms existing account IDs and slots;
Jellyfin creation remains a separate opt-in action.

Approvals require current administrator authorization, same-origin/CSRF checks
and an unexpired inventory revision. Fresh source checks precede one SQLite
transaction that saves encrypted Stripe links, media ownership, review notes and
a durable informational-role task. Source failure, changed review or changed
ownership rejects the approval. Legacy migration, mapping and access paths also
check approved ownership before acting. Verified account renames update the
ownership label inside the existing rename transaction while preserving owner,
slot and approval time; uncertain writes still require exact-ID readback. Gap
annotations do not grant access or change subscription/Family exemptions, and missing observations never justify
an automatic disable.

Role tasks return within a four-second delivery budget, continue with bounded
single-worker processing and survive restart. They change only the configured
safe organization roles, recheck current configuration and ownership, and expose
aggregate authenticated status without member IDs or credentials. A Discord
failure retains the approved identities and reports an explicit retry outcome;
it cannot create a media account or send credentials. Queue and completed-task
history are bounded, encrypted and scoped to the linked servers and guild.

Synthetic regression coverage includes 227-member bulk review, existing
Emby-only Stripe links, atomic rollback, ownership conflicts, source failures,
stale/revoked authorization, annotations, opt-in provisioning, role time budgets,
restart/retry safety and desktop/iPhone browser workflows. This is a code and
behavior review, not a production penetration test or a guarantee against all
vulnerabilities. Cached Stripe observations alone do not prove invoice payment;
the separately enabled invoice-backed authority described below is required for
billing enforcement.

## Future subscriber onboarding

The optional new-subscriber policy is disabled by default and requires the
separate automatic-provisioning switch and a selected subscription authority.
Trusted Discord messages require an exact configured plan; Stripe requires an
approved customer-to-Discord link, mapped price and verified paid invoice period.
Its private activation generation is encrypted and saved atomically with
settings, scoped to the configured guild and media-server identities. Clients
cannot supply or backdate the cutoff. Restarts preserve it; disabling or changing
scope invalidates queued automatic authority.

For the trusted-message authority, only fresh announcements for human members
who joined the guild after activation establish automatic Jellyfin provisioning.
Stripe records a private subscription baseline when billing automation is enabled;
only verified paid signups created after activation can enroll new accounts.
Existing membership opt-outs,
legacy account links, approved ownership, mappings and matching Emby account
names cannot be converted into automatic history migrations. Identity failures
remain for administrator review. Generic role events, reconciliation, unverified
Stripe observations and old messages cannot authorize first-time creation. Existing
ownership, current-recipient, server-binding, job-revision and uncertain-creation
protections remain in effect; new credentials use the ordinary private delivery
and expiring administrator recovery path. An encrypted pending-enrollment guard
survives process failure, report deletion and changes to the active configuration;
only verified completion or an explicit administrator decision clears it. Failure
holds update the exact original membership revision without overwriting newer
decisions or another server's record. Verification uses synthetic adapters
and local demo pages rather than real signups or live media accounts.

## Stripe billing observations and optional access automation

The Stripe connector uses restricted keys and GET requests to a fixed HTTPS
Stripe origin. It pins the API version, forbids redirects, bounds response bytes,
pagination, request concurrency, retries and total sync time. The initial connector
checked five Read permissions. Version 0.33.4 adds an Invoices Read probe to every
connection test because migration membership verification requires paid-invoice
access even with automation off. Permission failures use fixed, allowlisted
remediation messages. Upstream bodies and arbitrary errors are not logged
or echoed. Keys, minimized customer/subscription observations, Checkout identity
hints, approved Discord links and persisted invoice-backed authority proofs use
the existing authenticated encryption. Normal subscription-event responses omit
the private invoice authority proof.
Normal settings/status responses never return the key or customer contact data.
Customer review routes require the central current-administrator, same-origin,
CSRF and no-store protections. There is no public Stripe webhook endpoint.

With billing automation disabled, sync and link approval cannot call media-server
or membership mutations. An observed billing period alone is not a paid-through
date. Candidate identity fields
remain unverified until an administrator selects a freshly verified human guild
member. Reviews carry the catalog's own revision; key/guild changes and disconnect
invalidate saved links and stale asynchronous work. Failed or incomplete reads
preserve the previous complete catalog. Trusted MEE6 identity announcements only
record bounded hints and do not infer payment or customer ownership.

Verification uses synthetic Stripe, Discord and media adapters, including
desktop and iPhone browser workflows. Live MEE6 subscription visibility and
the actual source of Discord identity require verification after an operator
supplies a restricted key. Optional billing automation additionally requires
Invoices Read permission and confirmed paid invoice line periods for the exact
subscription, customer and mapped price. Reads are bounded and serial. Multiple
active subscriptions, unknown payment state, paused billing or incomplete reads
do not authorize automatic expiration. A cancellation cannot end access before its
verified paid period ends. Persisted event claims prevent replay after an uncertain
process interruption; unresolved actions require administrator review. Signed
billing webhooks are not implemented.

The optional subscriber-role cleanup backstop has a separate encrypted, default-off
policy and uncertain-write receipts. It requires live invoice-backed expiry,
approved customer identities, mapped prices, periodic refresh and Stripe as the
selected authority, independently of media-account automation. It removes only
explicitly selected roles through individual Discord role endpoints; it has no
role-add, member-removal or media-account mutation capability. Fresh hierarchy and
permission checks refuse administrator, media-organization, managed, unknown or
privileged roles. A whole-member complimentary policy, approved access exception,
or any confirmed Family account protects the entire owner from cleanup.

Each bounded serial pass rechecks billing freshness, link/price authority,
configuration, bot lifecycle and current exemptions before writes. Failed billing
reads invalidate cleanup evidence. Role readback distinguishes acknowledged
removal from uncertain writes; restart requires fresh billing verification and
reconciles current role state. Bounded retries pause after repeated failures, and
observing a removed role return pauses that member for review. A verified paid
renewal starts a new access cycle. Reports retain at most 200 outcomes with member
and role IDs, fixed safe explanations and timestamps, encrypted locally and exposed
only through the administrator/CSRF/no-store boundary. They are not administrator
DMs, public messages, or raw upstream errors. This does not identify which other
bot or administrator re-added a role or revoke unrelated channel permissions.

## Administrator bot message history

Enabled administrators can reopen the exact captured credential DM, including its
password, through the authenticated Activity message endpoint. Content is encrypted
at rest and excluded from normal job, status, alert and logging payloads. The UI
loads it only on request and discards it when closed or the session changes.
The default archive retention is 30 days, configurable independently of temporary
24-hour recovery credentials; zero retains messages until their activity is deleted.
Deleting an activity also deletes its message archive. A pending send after restart
is marked uncertain, never reported as acknowledged or automatically resent. Old
delivered credentials already removed by earlier versions cannot be reconstructed.
Encryption does not prevent an authorized administrator, host operator, or someone
holding both the database and secret key from reading the retained passwords.

## Reviewed account cloning and rename — 0.25.0

Clone reviews are short-lived, session-owned and private to memory, with at most
one per administrator session and sixteen globally. They expose proposed names,
Family choices and warnings, not source settings or playback history. Acceptance
takes only the retained review ID and revalidates server, source identity, policy,
preferences and destination names. Both endpoints require authentication, CSRF and
same-origin checks. Source settings are retained only in encrypted queued requests;
passwords use the existing encrypted, expiring one-time credentials path.

Only enabled non-administrator/non-template sources can clone. New accounts get
separate IDs and passwords. They remain disabled until copied permissions and
preferences pass readback; unknown restrictive policy fields fail closed. No
source mutations, ownership inheritance, token copying or automatic credential
delivery occur. Played flags are read once per job with explicit payload/time
bounds and rechecked through each new account's access. Upstream writes cannot be
atomic: a short create-to-disable interval exists, and already accepted changes
survive cancellation. Generated passwords are not exposed before settings pass.

Rename durably pins the current server, exact user ID, old/new names and a hash of
the live configuration before the remote POST. An uncertain write is never
automatically replayed; only exact-ID readback can reconcile it. Local journal,
mapping, role and ownership references update atomically, preserving pending
disable flags and account slots. Family profiles stay keyed to the original ID.
Pending unrevealed credentials block rename instead of being discarded. New
account/link records retain encrypted server bindings; legacy unscoped rows need
current scoped corroboration before mutation. Different-server bindings always
block. External concurrent configuration changes remain an upstream race which
readback detects when observable.

Incomplete clone journals remain distinct from ordinary provisioning and survive
report retention. Generic account recovery cannot replace their copied child
restrictions with default permissions. The rename recovery read returns only the
pinned names, user ID and whether readback permits confirmation. Confirmation uses
the durable pin and never repeats the uncertain remote POST.

## Protected-account played-history migration — 0.24.0

A session-owned, authenticated and CSRF-protected migration review can authorize
additive played flags on an existing enabled administrator or template account.
Only the server-retained review supplies its exact user ID/name, server identity
and protection flags; client-provided pins are rejected. Workers bypass all
provisioning, credentials, permissions, roles, ownership links and Discord delivery
for this path. Disabled or unverified targets remain ineligible. Renames, replaced
accounts, server/protection changes and settings changes stop work when observed.
Checks are coalesced every 100 mutation permits and around history reads/writes;
no-op matches do not trigger per-item policy requests. Upstream account changes
cannot be locked atomically, so accepted or in-flight played flags can remain after
a concurrent change. Existing account-management protections remain in force.

Reports retain machine-readable partial states for compatibility. A separate
versioned execution proof classifies only warnings from explicitly informational
callsites; message-text heuristics are not used. Matching coverage cannot override write or readback failures, unknown warnings, interrupted
work or old records without authoritative evidence. Unidentified history rows
remain visible outside that percentage.

## Native Jellyfin backup retention — 0.23.0

Native archive cleanup is a separate, opt-in helper capability. Enabling it requires
`JELLYPORT_JELLYFIN_BACKUP_CLEANUP=true` and write permission only on the helper's
Jellyfin backup-directory mount. Emby backup mounts remain read-only; raw archives
and helper work directories remain inaccessible to the web container. A compromised
helper with this capability can damage files in its writable backup directory, so
do not grant access to the whole Jellyfin configuration directory.

The administrator configures retention through an authenticated, CSRF-protected,
revision-checked endpoint. The default is disabled with seven backups to retain.
Only directly confirmed Jellyport creation responses establish durable ownership;
an imported archive must then pass validation before becoming eligible for deletion.
Existing, manually created and uncertain archives are not retroactively claimed.
Cleanup follows a successful import and uses authenticated exact-file requests,
archive fingerprints, bounded manifest validation and isolated file checks before
deletion. Changed or uncertain files are preserved. Cleanup status is separate from
import status; failure does not discard a validated matching catalog. These checks
do not protect against a compromised host, helper or administrator session, and
deletion does not guarantee forensic erasure or remove external backup copies.

## Findings addressed

| Area | Finding | Change |
| --- | --- | --- |
| First pairing and browser trust | An unconfigured installation accepted arbitrary Host/Origin values and allowed remote visitors to initiate pairing against a server of their choice. Setup could also initiate fixed-path requests to an arbitrary HTTP(S) destination. | Added Host validation, matching-Origin checks, cross-site request rejection, and the local-source plus local-hostname pairing boundary. Private Jellyfin addresses remain supported for the trusted setup operator. |
| Secure-cookie setup availability | Enabling Secure cookies before deployment prevented a browser on a private HTTP address from retaining the wizard session. | Added a separate local setup-only cookie, cleared on completion, while preserving Secure for ordinary sessions and the private-source plus local-hostname pairing boundary. |
| Session availability | A caller could allocate anonymous sessions until the shared global capacity prevented administrators from obtaining sessions. | Separated bounded anonymous and authenticated pools. Anonymous allocation is limited to 30 sessions per source address and 60 allocations per ten minutes. Existing administrator sessions are not evicted by anonymous-pool pressure. |
| HTTP resource use | Slow requests and unbounded upstream responses could hold connections or consume excessive memory. | Added finite inbound HTTP timeouts and bounded upstream reads: 1 MiB for authentication responses and 8 MiB for media responses. Declared and streamed oversize bodies are rejected; timeouts remain active while bodies are read. |
| Demo data isolation | Starting demo mode against production data could expose real records behind the published demo login and replace integration settings. | Demo mode refuses a production data directory. It requires a separate demonstration directory and uses simulated integrations. |
| Browser data minimization | The user-list route forwarded complete upstream user objects, including fields the interface does not use. | User lists now return only ID, name, administrator status and disabled status. Extra configuration, session, token, or plugin fields stay on the server. |
| Logout privacy | A failed logout request left private data displayed, and a retained browser cookie could restore the console during a sign-in refresh. | Logout has a finite deadline and clears private interface state on success or failure. Failed confirmation is reported; automatic refresh cannot reopen the console before a new explicit sign-in succeeds. Server-side logout immediately forgets the session and clears its cookie before attempting Jellyfin token revocation. |
| Runtime packages | The image contained unused npm CLI dependencies with published advisories and an available Debian Perl security update. | Updated Debian security packages and removed runtime npm, npx, and Yarn after installing production dependencies. The builder retains its build tools. |
| Release integrity | Mutable action tags, inherited CI permissions, retained checkout credentials, and rebuilding an image after its smoke test widened the release trust boundary. | Pinned action SHAs and the official multiarchitecture Node base digest; restricted CI permissions and checkout credentials; disabled unnecessary publisher package-manager caching. Each architecture's candidate is built once with provenance and an SBOM, tested by its exact registry digest, and included in release tags only after both candidates pass. |
| Container confinement | The runtime did not require a writable root filesystem or an unrestricted process count. | Compose examples now use a read-only root filesystem, a 16 MiB `noexec,nosuid` temporary filesystem, and a PID limit of 128, alongside the existing unprivileged user, dropped capabilities, and `no-new-privileges`. Application data remains writable through its dedicated mount. |

Automatic publication requires successful full runtime Checks from a same-repository push to `main`. Manual publication can also use full manual Checks for that exact current-main revision; documentation-only checks cannot authorize an image. The publisher verifies the tested commit against current `main` and checks again before promoting tags. Fork pull-request code is not checked out in the privileged publisher. Untagged candidate digests can exist in the registry before smoke tests finish; `latest` and commit tags are assembled only from the candidates that passed. See [delivery gates](development.md#merge-and-publication-gates).

## Session and user-data safeguards reviewed

The review checked authorization on canonical matched API routes, including encoded URL aliases; CSRF checks on mutations; session rotation and logout; current Jellyfin administrator validation; strict input schemas; sanitized upstream errors; and the separation of browser tokens from service credentials. Session cookies are HttpOnly and SameSite Strict. Responses use `no-store`, a restrictive Content Security Policy, framing restrictions, and a no-referrer policy.

The React interface renders untrusted names and errors as text, permits only HTTP(S) external links, and does not persist credentials in localStorage or sessionStorage. Password and API-key inputs are cleared after submission. Generated credentials have a one-time reveal operation and a retention limit; successful Discord delivery consumes the retained reveal copy. Logging and API error responses must not contain passwords or tokens.

Account and Discord regression coverage includes durable Discord-ID ownership, renamed or recycled usernames, concurrent ownership claims, membership changes while jobs wait, and manually disabled accounts. The review also checks encrypted secret records and restrictive database/key permissions. These tests use synthetic users, media, tokens, and bot adapters.

Defensive regressions cover the new Host/Origin and setup boundaries, session-pool isolation and allocation limits, bounded upstream reads and timeouts, and demo isolation. Application test totals belong to the corresponding CI result and are intentionally not fixed in this document.

Cookie behavior follows the [Secure, HttpOnly, SameSite and Path definitions](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie). The browser-facing scheme determines whether a Secure cookie can be used; an HTTP hop between an HTTPS reverse proxy and Jellyport does not change that browser requirement. HTTP pairing remains appropriate only on a trusted local or encrypted connection because its API key and bootstrap session are not encrypted by the cookie attributes.

## Manual API-key setup and replacement

Create a dedicated key in Jellyfin's **Dashboard → Advanced → API Keys** before pairing. `Jellyport` is a recommended label for administration; no particular name is required. The app validates the supplied key against the selected server without creating or revoking keys. The local pairing boundary, Host/Origin checks, CSRF protection, server identity binding, response bounds, and sanitized upstream errors continue to apply. A valid integration key enables background work; it does not establish a browser administrator session.

An authenticated administrator can replace the background key by submitting a pre-created key to `POST /api/auth/service-key`. The replacement is validated against the bound server before saving. A changed source/destination URL or API key invalidates queued settings before remote work; review and queue a new job after replacement. Running work checks the current connections at its guards, while an already accepted remote operation can still finish. Manually revoke obsolete keys in Jellyfin. Existing paired installations keep working with their saved key without a data reset. Local authentication recovery retains data and the original server identity, and requires pairing again with a valid key for that server. Neither replacement nor local reset deletes or revokes keys at Jellyfin.

## Household continuity

An encrypted record separates each server's authenticated identity and current transport address from the original keys used by the relationship stores. An approved move preserves those keys only for the same server. Pairing checks the original Jellyfin server ID. Emby uses stored server evidence or an authenticated comparison with the old address. A changed or unverified identity cannot authorize a move. In-flight operations continue to check the transport and account details they approved.

Households assemble each slot from existing confirmed ownership, exact mappings, lifecycle links, roles, Family flags and current billing evidence. Conflicting IDs do not create an inferred pair. Per-source migration state is encrypted and keyed by the source server and user IDs. Clearing an Activity report leaves the last verified sync available. Older jobs lacking source bindings cannot establish one. The upgrade regression uses a [reproducible synthetic database](../tests-ts/fixtures/generate-household-bdc7d6b.mjs) exported from the audited revision.

## Passive check results and residual findings

Checks on 8 October 2026 included:

- `npm audit` for the complete lockfile and production dependencies: no known advisories reported. Lockfile entries have integrity hashes and resolve through the npm registry.
- Gitleaks 8.30.1 across the seven commits present at review start: two alerts, both verified synthetic fixtures—a deterministic Fernet compatibility key and a test Discord identifier. No real credential leak was identified. Additional historical pattern checks covered 359 file versions without finding private-key, access-token, or private deployment-path patterns.
- Built-frontend and exported-image checks: no emitted frontend source maps, server secrets in frontend assets, source-tree copies, or application data files in the runtime image. Runtime package-manager executables and application/dependency source maps were removed.
- All three Compose configurations validated; workflow YAML parsed and actionlint passed. Zizmor 1.28.0 findings fell from 21 to one generic `workflow_run` warning. Its untrusted-checkout concern was reviewed against the explicit same-repository, push, branch, and commit checks above.
- The hardened ARM64 image built successfully. Trivy 0.72.0 used a freshly downloaded vulnerability database for the original image and the same database for the hardened-image comparison. This passive scan did not run Jellyport against a deployed media server. It did not establish AMD64-specific runtime behavior.

| Trivy package/advisory records | Before | After |
| --- | ---: | ---: |
| Node packages bundled with the unused global npm CLI | 21 | 0 |
| Debian records with an available fixed package version | 13 | 0 |
| All Debian records, including unfixed and source-package matches | 235 | 222 |

The 13 fixed Debian records all concerned `perl-base`, upgraded from `5.36.0-7+deb12u3` to `5.36.0-7+deb12u4`. Debian documents the fixed version for [CVE-2026-13221](https://security-tracker.debian.org/tracker/CVE-2026-13221) and [CVE-2026-42496](https://security-tracker.debian.org/tracker/CVE-2026-42496). Jellyport does not invoke Perl, shell commands, or archive extractors, so the original scanner severity does not demonstrate a remote application exploit.

The remaining 222 Debian records comprise one critical, 48 high, 95 medium, 77 low, and one unknown severity match. They are package/advisory records, not 222 independently demonstrated application vulnerabilities. No fixed Debian package version was reported for them in this scan. Several involve source-package matches or utilities that Jellyport does not invoke; remaining high-severity records still require vendor-update monitoring and continued reachability review.

The remaining critical record, [CVE-2023-45853](https://security-tracker.debian.org/tracker/CVE-2023-45853), concerns MiniZip code in zlib's source package. Debian explicitly says the affected MiniZip code was not built into the Bookworm binary package in question. It is therefore inapplicable to the installed `zlib1g` binary. This specific exclusion does not dismiss the other Debian findings.

Passive inspection of the final ARM64 image's ELF dependencies and installed files further classified all 48 high-severity records:

| Installed packages | High records | Relevance to the reviewed Node application |
| --- | ---: | --- |
| `bsdutils`, `libblkid1`, `libmount1`, `libsmartcols1`, `libuuid1`, `mount`, `util-linux`, `util-linux-extra` | 40 | Five mount/namespace advisories repeated across eight binaries from the same source package. They concern privileged `mount` or `nsenter` behavior, such as [target-path redirection](https://security-tracker.debian.org/tracker/CVE-2026-53613) and [cgroup-authority inheritance](https://security-tracker.debian.org/tracker/CVE-2026-78408). These libraries are not Node ELF dependencies, and Jellyport does not invoke those commands. Capability removal and `no-new-privileges` remain important. |
| `gzip` | 1 | [CVE-2026-41992](https://security-tracker.debian.org/tracker/CVE-2026-41992) affects the GNU command's LZH decoder. The command is installed but not invoked by Jellyport; Node's compression support does not execute GNU gzip. |
| `libacl1` | 1 | [CVE-2026-54369](https://security-tracker.debian.org/tracker/CVE-2026-54369) concerns pathname ACL operations by a privileged caller. Node does not link this library, and no Jellyport ACL caller was identified. |
| `libsystemd0`, `libudev1` | 2 | [CVE-2026-16742](https://security-tracker.debian.org/tracker/CVE-2026-16742) concerns `systemd-homed`, which is absent from this image. Neither library is a Node dependency. |
| `libtinfo6`, `ncurses-base`, `ncurses-bin` | 3 | [CVE-2025-69720](https://security-tracker.debian.org/tracker/CVE-2025-69720) concerns the `infocmp` command, rather than Node's terminal handling. Node does not link libtinfo or invoke infocmp. |
| `perl-base` | 1 | [CVE-2026-9538](https://security-tracker.debian.org/tracker/CVE-2026-9538) concerns `Archive::Tar`; that module is absent from the minimal installed Perl package, and Jellyport does not invoke Perl. |

That classification does not mean every remaining Debian record is unreachable. Node actually depends on `libc6`, `libstdc++6`, `libgcc-s1`, and the associated math/thread/loader libraries; the image contains no native Node addon files. Two medium-severity matches deserve explicit continued attention:

- [CVE-2026-8674](https://security-tracker.debian.org/tracker/CVE-2026-8674) affects glibc resolver initialization with an excessively long DNS search domain. Node imports `getaddrinfo`, so a malicious or invalid resolver configuration can be relevant to the running service. Keep host/Docker DNS settings and DHCP/VPN configuration under trusted control. This is a conditional availability risk, not a demonstrated HTTP data leak.
- [CVE-2026-95619](https://security-tracker.debian.org/tracker/CVE-2026-95619) concerns integer overflow in libstdc++ aligned allocation. Node imports aligned array allocation from this library. No Jellyport request path that supplies an overflowing allocation size was established; request and response bounds do not constitute a patch for the native runtime.

No fixed Bookworm package was available for these two matches during the review. They require ongoing vendor monitoring and updated image builds when fixes become available. The inspection establishes installed code and dependencies, not complete native-code reachability or proof of exploitation; the remaining medium/low records have not all received function-level analysis.

The pinned Fastify 5.12.5 version is newer than the published fixes for the [malformed-URL authentication bypass](https://github.com/fastify/fastify/security/advisories/GHSA-p68q-wchp-6fh7) and [proxy hop-count spoofing](https://github.com/fastify/fastify/security/advisories/GHSA-3m5p-2c4r-xxw2). The reviewed runtime uses Node 24.21.0; follow [Node's security announcements](https://nodejs.org/en/blog/vulnerability) and apply future updates. Workflow pinning follows [GitHub's secure-use guidance](https://docs.github.com/en/actions/reference/security/secure-use), and weekly Dependabot checks maintain Docker and action references.

## Migration and mapping follow-up — 0.4.0

The 0.4.0 migration and manual-mapping changes received an additional focused source review and fixture regressions. Mapping records and playlist journals are encrypted and scoped to the configured server pair; explicit destination IDs and revisions prevent queued work from silently following edits or replacement accounts. Verified Discord IDs, rather than free-text labels, authorize differing-name links. Browser logout clears mapping data, and upstream user/item objects are projected before preview responses.

Detailed writes allow only portable user-data fields and refresh destination activity before merging. New-account preference copying uses an allowlist, and profile images use fixed authenticated endpoints with raster, size, and dimension checks. Imported playlists set private visibility, owner, and all matched entries in one request; subsequent runs never append to potentially shared copies. Uncertain creation is journaled before the request and requires review. Source playlist counts, aggregate entries, and creation payloads are bounded. These changes do not remove the deployment and native-package limitations documented above.

## Background history-review follow-up — 0.11.2

History previews run as bounded, read-only tasks instead of holding a reverse-proxy request open. Starting, polling and canceling a review require the current administrator authorization; mutations also require the session's CSRF token. Each task belongs to the exact browser session, and unknown, expired or differently owned task IDs return 404. Tasks are memory-only, cleared on sign-out, restart or a configuration change, with a 15-minute deadline and 10-minute completed-result retention. The installation allows at most two running tasks and sixteen retained tasks. Canceled work closes its dedicated upstream clients. Since 0.13.0, live preview checks identities without catalog or playlist reads and explicitly defers history details. Saved-snapshot preview reads playlist metadata and serializes its expensive matching with actual source migrations. Complete playlist-entry reads and private-copy verification remain in execution.

Preview responses retain projected account and matching fields rather than arbitrary upstream objects, and errors remain sanitized. Matching progress reports completed users, not sensitive upstream response contents. Existing Host/Origin checks, no-store headers, session revocation, and protected template/administrator/disabled-destination checks still apply. The selected template is rejected as a destination before expensive catalog matching begins. A preview does not grant permission to bypass the migration job's fresh account, ownership, server, and mapping checks.

Retained preview details are bounded to 200 unmatched and 200 ambiguous items per user and 20 candidates per ambiguous match, while keeping complete summary counts. Diagnostic names, types, and IDs accept only bounded primitive strings; arbitrary nested plugin fields are excluded. Completed results larger than 8 MiB are rejected rather than retained or returned. These bounds reduce retained memory and browser-response size without truncating the actual migration's matching work.

## Migration throughput follow-up — 0.11.3

Within one account, item-state transfer uses at most four workers, grouping all matches for the same destination item into one ordered sequence. Potential detailed updates still require a fresh, user-scoped destination read before the merge and write. Snapshot no-ops avoid additional user-data requests, and no personal-state or permission cache is shared between users. Guard failures stop new work and all workers drain before releasing the account operation, so concurrent writes cannot escape the mutation lock. Mutations still have no automatic transport retry after an uncertain response.

Destination library pagination requests the total on the first page only. Later count-disabled responses can contain a page count or zero; those values cannot truncate the catalog. A missing or invalid first total falls back to reading until an empty page, preserving repeated-page detection and the supported size bound. Since 0.13.0, the live source uses one user-neutral matching catalog without total counts and reads fresh per-user state in explicit-ID batches. Playlist matching reuses identity indexes scoped to that account's already validated destination catalog. It does not substitute an unrestricted destination catalog for the user's accessible items. Complete mode does not filter away supported personal state.

Within a saved-snapshot preview, only fresh destinations share a sanitized default template or server catalog after removing personal state. Existing destination reads and actual migrations remain user-scoped. That destination cache does not cross preview or settings boundaries. The separate 0.13.0 source metadata cache excludes personal state, binds credentials and source identity, and is reused across users with bounded retention. Saved job diagnostics use the same per-user 200 unmatched, 200 ambiguous, and 20-candidate bounds as saved-snapshot preview details, while summary counts and actual migration work remain complete. Live preview returns deferred statistics instead of incomplete counts.

The optional `migration_scope` accepts only `complete` or `watched_only`, defaulting to Complete. The scope is passed to the session-owned preview runner and persisted with queued migration requests. Watched-only mode deliberately narrows source data and writes to played status plus a safe original date when marking an item played; it does not import resume positions, counts, favorites, ratings, playlists, images, or source preferences. It retains account identity, mapping, ownership, authorization, CSRF, template/administrator protection, and fresh detailed-write checks. Destination catalog access stays user-scoped in both modes, and changing scope does not authorize cross-session preview access.

Strict preservation of unrelated item fields requires the modern partial-field user-data API. If that API is unsupported, the legacy watched-item endpoint may update counts, resume positions, or dates as server side effects even though watched-only mode sends none of those explicit updates. The compatibility warning makes this limitation visible; the narrower scope is not a guarantee against legacy endpoint behavior.

Progress counters are periodically persisted observations, not a durable per-item replay authorization. Account creation persists its uncertainty journal before the create POST, so a crash before recording the remote response still blocks blind replay. Playlist uncertainty journals retain their immediate safety writes. Restart recovery still marks previously running jobs interrupted for administrator review, and live Jobs progress does not make a partially observed operation safe to repeat blindly. Synthetic tests and local container checks validate behavior; production speed and load effects have not been benchmarked.

## Discord member discovery follow-up — 0.5.0

Member lookup is protected by the existing administrator session, origin checks, and `no-store` response headers. Searches target only the configured Discord server and return six identity-selection fields, excluding SDK objects, tokens, email addresses, avatars, and role lists. Queries are bounded to 2–64 characters, results to 25 members, and upstream waits to 20 seconds; the route allows 60 searches per source address per minute. Browser searches are debounced and cancelled on changes or unmount, and stale responses are discarded.

Search results are suggestions. Selecting a username or nickname does not bypass the existing fresh Discord ID, membership, account ownership, or mapping-revision checks before saving a verified mapping, provisioning an account, or delivering credentials. Automatic MEE6 username resolution accepts only a unique exact actual username from a complete search; display names and nicknames never establish ownership. Username-only announcements still cannot prove historical ownership after a rename or reuse, so durable IDs and current membership roles remain the reliable lifecycle sources.

All 580 fixture tests, the production build, and local hardened demo/fresh-container smoke checks passed. The full npm dependency audit reported no advisories. This follow-up used synthetic identities and did not contact a live Discord server; the native-package and deployment limitations above remain applicable.

## Account roles follow-up — 0.6.0

Jellyport account roles are settings presets, not additional operator permissions. Managing or applying them requires the existing enabled Jellyfin administrator session, with the same authorization, origin/CSRF, and `no-store` boundaries as other protected API routes. A role import reads fixed authenticated Jellyfin user and display-preference endpoints. Only bounded, explicitly supported policy, configuration, and display fields are retained; arbitrary custom preference keys, authentication providers, passwords, PINs, login counters, disabled state, and administrator escalation are excluded. Import requires an enabled non-administrator source account and does not mutate it.

Roles and account-role assignments are encrypted, bound to the verified Jellyfin server identity, and independent of the import source after saving. Each account has one assigned role. Saving, replacing, or assigning a role causes no remote settings write. Applying requires an explicit set of setting groups and up to 100 selected accounts. The queued job pins the role revision, assignment revision, server identity, and target user identity, then rechecks them before each section is written. Administrator, disabled, template, renamed, and replacement targets are refused. Role policy updates preserve current account-specific and authentication fields; display updates merge only the supported preference allowlist.

Default roles apply only during new-account provisioning and take precedence over portable Emby preferences. Existing-account migrations retain their permissions and preferences. Changing a default or saved role while work is queued does not silently redirect that work to another revision. Supported home settings are applied through server-backed Jellyfin Web preferences; the app neither imports arbitrary Emby client dictionaries nor claims control over device-local TV/mobile settings.

The browser renders snapshots, names, and import warnings as escaped text without a raw JSON editor or browser-storage persistence. Loading, import, and mutation requests are aborted on unmount, and late responses cannot restore private role data or trigger success callbacks after sign-out. Application state records successful section revisions; it does not continuously compare live settings or enforce later changes. A successful record does not prove that a user has not subsequently edited their Jellyfin preferences. This follow-up preserves the host, backup, upstream-server, and native-package limitations documented above.

All 707 fixture tests, the production build, and local hardened demo/fresh-container smoke checks passed. Browser verification covered importing, saving, assigning, selectively applying, and choosing a template-free default role using isolated simulated servers. The full npm dependency audit reported no advisories. No production accounts, media servers, Discord memberships, or billing services were contacted or changed.

### Shared Home settings follow-up — 0.6.1

Home snapshots also preserve the bounded `tvhome` orientation (`horizontal`, `vertical`, or default) and intentional blank defaults in the ten supported Home-row slots. An unset nullable TV layout is normalized to a safe default string during import. Unsupported orientations, prototype-bearing input, arbitrary custom preference keys, and client-local settings remain excluded. These values use the existing authenticated shared preference endpoint and encrypted role records; no new server scopes or credentials are introduced. All 724 fixture tests, the production build, and a local hardened demo-container smoke check passed. The new regressions cover complete Home-row ordering, hidden/default rows, template-free provisioning, and ad hoc Home updates while preserving unrelated account data. No production services were contacted.

### Multiple accounts per membership — 0.7.0

Membership allowances are encrypted and scoped to the paired Jellyfin identity. Account ownership remains unique, with independent account slots, pinned Jellyfin IDs, and per-slot pending access flags. Legacy identity links migrate transactionally to slot 1. A numbered username never authorizes claiming an existing account: explicit approved mappings or existing identity links are required. Unknown subscription plans remain in review; generic active-member roles preserve a known tier rather than inventing billing entitlements. Automatic downgrades require both provisioning and disabling consent.

Queued membership work checks the current entitlement revision before remote writes and credential delivery. Creation, downgrade, and cancellation mutations serialize to prevent an in-flight account from escaping an approved suspension. Cancellation holds survive ordinary role reconciliation, and renewals restore only entitled accounts disabled by Jellyport. Reviewed account counts and names are checked again before accepting a web update. Protected, renamed, mismatched, and independently disabled accounts require review. Explicit secondary-account recovery retains the ownership and entitlement checks.

Validation passed: 832 tests, production typecheck/build, an npm audit reporting zero known dependency vulnerabilities, and a hardened local Docker smoke check. New HTTP tests verify administrator authorization/revocation, CSRF, cross-site rejection, no-store responses, strict request bounds, stale reviews, and exclusion of passwords, tokens, and arbitrary metadata from membership responses. Lifecycle tests cover migration, separate histories/passwords, collisions, upgrade/downgrade/renewal, uncertain writes, cancellation races and holds, and server scope changes. The new interface was inspected with synthetic local accounts; no production server, Discord, or billing account was contacted.

<a id="playback-workload-follow-up--0130-patch-candidate"></a>

## Playback workload follow-up — 0.13.0

Historical review of the change merged on **2026-10-13** in
[PR #11](https://github.com/Cruv/Jellyport/pull/11). The original anchor is kept
for existing links; this is completed implementation evidence, not pending work.

The October 8 production evidence supports catalog-read contention as a strong
suspect, not a proven Emby lock or query-plan diagnosis. The replacement live path
avoids recursive user-scoped catalog enumeration during preview and migration.
Only one user-neutral matching catalog is collected and pinned during a job;
source state is read fresh through bounded explicit-ID requests. Credentials,
server URL, server identity and version scope cache reuse, and personal state is
excluded from the cache. Source preparation failure stops the remaining batch
instead of repeating a failed catalog build for each user. Complete mode retains
state that played/favorite/resumable filters would omit.

One source governor admits one heavy read, bounds its waiting queue, leaves
500 ms idle after completion, and uses a five-second deadline. A two-second
response, network/server rejection, timeout or active-request cancellation opens
a five-minute cooldown, extended by a longer sanitized Retry-After duration up to
24 hours. Queued callers fail promptly instead of producing an automatic retry
storm. In-flight client cancellation does not prove Emby has stopped an accepted
query, which is why active cancellation also opens the circuit. Failed work is
not automatically resumed when the cooldown ends.

Retained catalog, personal state and playlist data have incremental item and byte
limits. Playlist entries have 32 MiB per-read and aggregate retained-payload
budgets in addition to count limits. These measure serialized payloads, not exact
JavaScript heap or RSS. Queued cancellation removes encrypted requests/settings
transactionally; active cancellation preserves applied changes and drains item
workers before releasing the account mutation lock. The authenticated cancel
route retains the existing current-administrator, CSRF and origin boundaries.

Workload logs contain fixed operation/outcome labels and aggregate counters and
durations. They exclude URLs, query strings, credentials, account/item IDs,
names, paths and personal playback values. Logs never receive arbitrary upstream
errors or DTOs. The existing browser session and response-minimization boundaries
remain in place.

The source contract was verified using an isolated Emby 4.10.1.0 container and
synthetic media. Mocked large-catalog, failure, memory-budget, cancellation,
cache-scope and preservation tests covered the merged change. No production
deployment or load test was performed in that review. The live cold catalog still
uses documented name ordering and OFFSET pagination, and database captures
still consume I/O; the legacy Online Backup method can delay WAL checkpoints.
Neither path guarantees zero
playback impact. See [performance safety](performance-safety.md) for evidence,
limits, tradeoffs and the separately approved production-verification plan.

## Best-effort file-copy capture

Opt-in `JELLYPORT_SNAPSHOT_METHOD=file_copy` performs ordinary read-only copies of
`library.db`, `users.db` and available WAL files into helper-private work space,
without opening/querying SQLite on the source. Normal WAL recovery, integrity and
schema validation operate only on those private copies. There is no source
checkpoint, source journal change, `.recover` salvage or publication of repaired
data. The encrypted allowlisted projection remains the only output accepted by
the web service; failures retain the last good capture with no automatic live
history fallback. Capture metadata identifies `source_type: file_copy`; legacy
records with the method omitted retain Online Backup semantics.

This method needs no ZFS, downtime or special storage and reuses the existing
daily schedule. It avoids a source SQLite read transaction but continues to use
disk bandwidth and CPU. Copies taken during writes are not atomic, and successful
integrity checks cannot establish semantic completeness or recent-history
coverage. Private raw user data increases the importance of helper work-directory
isolation and cleanup. Complete migrations still read current identity,
preferences, profile images and playlists through the API; destination state is
also live. Neither file-copy nor Online Backup makes the whole migration offline
or guarantees zero production impact.

## Deployment boundaries that remain important

Keep the administration interface on a trusted LAN or VPN, or behind an HTTPS reverse proxy with restricted access. Configure `JELLYPORT_ALLOWED_HOSTS` for the proxy hostname. Preserve Host headers and keep the raw application port private. Forwarded client addresses are not trusted; requests through one proxy share its peer address for rate limits.

Restrict the data mount to the intended service user, protect backups, and retain the database and matching encryption key together. Never mount the Docker socket or unrelated host directories into Jellyport. Use a separate empty directory for demo mode. If an administrator session, service key, bot token, host, or backup is compromised, revoke the affected credentials at their issuing services and investigate the data exposure; at-rest encryption and HttpOnly cookies cannot undo that compromise.

This review did not assess the deployed firewall, NAS permissions, reverse-proxy configuration, TLS certificates, backup storage, or the security of Jellyfin, Emby, Discord, MEE6, or Stripe themselves. Passive scanner results and regression tests reduce specific risks without proving that an installation is immune to data leaks, denial of service, or unknown vulnerabilities.
