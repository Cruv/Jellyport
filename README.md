# Jellyport

Jellyport moves **played status and favorites from Emby to Jellyfin**. Review the
account matches, approve a group or pick one person, and see what transferred.
Jellyport preserves existing passwords and newer Jellyfin activity. You can run
it without Discord or Stripe.

## Start Jellyport

From a checkout of this repository, run the published image with Docker Compose.

```sh
docker compose pull jellyport
docker compose up -d --no-build
```

Open [Jellyport on this host](http://127.0.0.1:8000). The default Compose file
keeps the web port on loopback and stores settings and jobs in a named volume.
Complete pairing on a trusted local connection before exposing a proxy.
For Portainer, HTTPS or a shared network, follow the
[deployment guide](docs/docker-deployment.md).

## Make your first migration

1. **Connect Jellyfin.** In the Jellyfin dashboard, open **Advanced → API Keys**.
   Create a key and enter it with a server URL the container can reach. Select
   **Continue to sign-in** and sign in as a Jellyfin administrator.
2. **Connect Emby.** Enter its URL and API key in **Set up your first migration**.
   Choose a regular Jellyfin user whose permissions new accounts should inherit.
   Select any suggested folder pairs that point to the same media.
3. **Review accounts.** Choose **Continue to migration**. **Approve & migrate**
   starts every ready match across all pages. For one account, select the user
   and choose **Preview migration**. Resolve uncertain matches in **Exceptions**.
4. **Open Activity.** Review verified transfers and unmatched titles. For a new
   account, reveal the generated password here unless Discord delivered it.

Progress within a video and playlists stay in Emby. See
[what transfers](docs/migration-capabilities.md) and
[how to keep accounts in sync and switch off Emby access](docs/sync-cutover.md).

## Optional setup and reference

- [Connect Discord](docs/discord-setup.md) for private delivery, or
  [onboard paid members with MEE6 roles](docs/discord-onboarding.md).
- [Manage accounts, permissions and memberships](docs/operator-guide.md)
  or [connect Stripe](docs/stripe-automation.md).
- [Import saved Emby history](docs/emby-plugin-backups.md) and
  [use a Jellyfin matching catalog](docs/jellyfin-backup-catalog.md).
- [Back up the data and encryption key](docs/docker-deployment.md#existing-installations-and-backups)
  before upgrading. Select the running version in Jellyport to see its release
  date, notes and commit, or browse the [changelog](CHANGELOG.md).
- [Try the local demo](docs/development.md#commands-and-isolated-development),
  [read the API guide](docs/http-api.md) or [report a security issue](SECURITY.md).
