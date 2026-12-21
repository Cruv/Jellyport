# Sync and cutover

Open **Migrate users**. Choose **Sync & cutover** on a migrated account or select several accounts first. Each action lists the people it can affect. A skipped or failed row does not block the others.

- **Enable daily sync** keeps copying new plays and, if included in the original migration, favorites. **Pause daily sync** stops future scheduled runs. **Sync now** makes one pass. A repeat sync uses the saved history preference of the original migration.
- **Cut over to Jellyfin** queues a final live read of Emby, even if normal sync uses a saved backup. Jellyport checks the selected Jellyfin account and reads its history back before turning off access to that Emby account. Check the roster for the cutover result. Open Activity to inspect the sync. A covered migration can have skipped titles. Resolve any remaining gaps you care about before cutover.
- On the completed row, **Undo** then **Re-enable Emby** reverses a confirmed cutover while access is still allowed. It does not erase Jellyfin activity. A separate administrator access change takes precedence.

After a successful change, Jellyport sends the confirmed owner a private Discord notice with the Jellyfin sign-in address. An unlinked account has no recipient. The roster shows when you need to contact a linked member yourself. No password is sent.

## Recovery and limits

A failed, canceled or interrupted final sync cannot authorize a disable. If the access change itself was interrupted, use **Verify Emby disable** or **Verify Emby restore** to read back the result. If Emby retained the original policy, choose **Keep Emby enabled** or **Keep Emby disabled**. These actions read access without repeating the write. A new operation requires a fresh selection. Jellyport cannot detect an external change that returns the same policy between reads.

The final read and the Emby change run on separate servers. Activity after the last read may be absent from Jellyfin. The final verification has a ten-minute freshness limit. That limit applies to the live sync, not to a saved migration decision. The authenticated Emby key needs permission to edit user access for this optional operation.

Only previously verified account pairs qualify. Unlinked pairs can sync. For linked accounts both sides must still belong to the same confirmed owner and slot. Replacing a server or account, losing authority or a pending account recovery stops automatic work. Cutover excludes Family accounts, administrators and the Jellyfin template. A sync never provisions an account, changes its owner or issues credentials.

Daily sync starts automatically for new verified account pairs. Existing choices, including paused accounts, stay as saved. Every five minutes, an idle worker scans a rotating page of up to 128 encrypted records and admits up to three due accounts. The next attempt waits at least a day. A busy server, playback pacing and a large queue can delay a pass. Scheduled work pauses during cutover. Each sync uses the same [source limits](performance-safety.md) and [addition-only history rules](migration-capabilities.md) as a manual migration.
