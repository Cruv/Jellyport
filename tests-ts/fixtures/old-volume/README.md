# Synthetic Jellyport 0.45.0 data volumes

Twelve data folders as Jellyport 0.45.0 leaves them on disk, kept as text. They exist to test the code
that reads the old connections once, and to rehearse the change of version.

**Every value is invented.** The addresses use `.test` names, which cannot resolve. The API keys and
the Discord token say that they are synthetic. The Discord IDs count up from 1200000000000000001,
which decodes to January 2024. `secret.key` was generated for these files and has never protected
anything else.

| Variant               | What the volume holds                                                                                                                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full`                | Sign-in, Jellyfin, Emby, Discord, plan roles, path mappings, a linked member, one finished, one running and one waiting job. The automatic switches are on.                                    |
| `no-discord`          | Sign-in and Jellyfin only.                                                                                                                                                                     |
| `fresh`               | The first start, with nothing configured and no `settings` row.                                                                                                                                |
| `emby-never-verified` | Upgraded from 0.35.0 while Emby was unreachable. The Emby address and key are saved, but no server ID is known. It contains **no `unverified_emby` row**, and no other identity row.           |
| `emby-cleared`        | The same upgrade, after which Emby was disconnected. The `unverified_emby` row holds only the former address. The Emby address and key in the settings are empty.                              |
| `emby-disconnected`   | Emby was verified, then disconnected. The `emby` identity row stays. The address and key are empty.                                                                                            |
| `emby-no-key`         | Emby was verified, then its key was removed. The address and the `emby` identity row stay. The key is empty. Only a direct call to the settings route does this; the old settings page cannot. |
| `emby-address-only`   | An Emby address saved with the key left blank on the old settings page. The key is empty and there is no `emby` row.                                                                           |
| `emby-no-address`     | An Emby key saved without an address. The address is empty and there is no `emby` row.                                                                                                         |
| `signin-reset`        | A working installation after the old `reset-auth` command. Sign-in is `pending`, with the former address and server ID. The Jellyfin address, key and identity row are still there.            |
| `signin-reset-moved`  | The same with `--server-url` and a new address. The sign-in row has the new address. The settings and the identity row still have the old one.                                                 |
| `discord-off`         | Discord was set up, then switched off. The token, IDs and roles are still saved, and `discord_enabled` is false.                                                                               |

Each folder holds `jellyport.db`, `jellyport.db-shm`, `jellyport.db-wal` and `secret.key`, compressed
with Brotli and written as base64, and a `manifest.json` with sizes, hashes, table counts, package
versions and the plain values that a reader must find.

**The old volume holds the Jellyfin address twice, and the two can differ.** The manifest calls them
`settings_address` (`settings.jellyfin_url`) and `sign_in_address` (`auth_state.serverUrl`). They
differ in `signin-reset-moved`, where the sign-in address is the newer one.

The process that wrote each volume was killed, so its last changes exist only in the `-wal`.
`without_wal` in the manifest records the older values that a reader sees if it ignores that file. In
`fresh` even the tables exist only in the `-wal`. The `-shm` is SQLite's index of the `-wal`, exactly
as the killed process left it. A reader should not need it: SQLite makes a new one when it is
missing, and the test finds the same values either way.

`index.ts` rebuilds a volume into an empty folder:

```ts
const manifest = materializeOldVolume('full', directory);
```

Opening a database changes the files beside it. Work on a copy if the original bytes matter.

## How they were made

`scripts/make-old-volume.ts` takes the released source from git history, runs it in a temporary
folder against invented media servers and a private Discord gateway on 127.0.0.1, and sets it up
through its own HTTP routes, and for the two resets its own `reset-auth` command. No code outside the released application writes the old format. The
script needs the full git history and the installed packages.

To make the volumes somewhere else, or to replace these files as well:

```sh
node --import tsx scripts/make-old-volume.ts /tmp/old-volumes
node --import tsx scripts/make-old-volume.ts /tmp/old-volumes-new --write-fixtures
```

Every run carries the same values. The bytes differ, because the old application uses a new random
key, random record IDs and the current time. The size of a `-wal` can differ too.
