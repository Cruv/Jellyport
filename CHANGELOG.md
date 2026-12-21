# Jellyport changelog

## [0.45.0] - 2026-12-21

- Connect Discord and choose MEE6 roles together. Give members the same Jellyfin sign-in address in welcome and cutover messages.
- Use the same paid-role checks for both suggested and custom account names. Reserve exact usernames when they overlap with numbered household accounts.
- Show which accounts a downgrade or cutover will affect. New verified migrations start daily sync automatically and keep existing pauses.
- See more exceptions on phones, find members by name and open shorter account reports.

## [0.44.0] - 2026-12-21

- See account issues first. Resend a refused private message without repeating the history merge.
- Check and continue an interrupted creation with the original account and history selection.
- Undo a completed cutover from its refreshed row. Bulk actions clear their selection.

## [0.43.0] - 2026-12-21

- Stripe connects customers with a confirmed Discord ID and matching paid role during sync. Confirm remaining name matches together and choose unmatched members by hand.
- Keep previously unlinked customers separate on later syncs. MEE6 onboarding and history migration work without Stripe.

## [0.42.0] - 2026-12-21

- Use Migrate to link existing accounts, change a name or choose a Discord owner. Old bookmarks open the plan.
- Keep the existing Jellyfin account when only capitalization differs. Recent Discord joins show the join date for individual approval.
- Start household reviews with the next free account numbers. Reviews stay available while their inputs and administrator session remain valid.

## [0.41.0] - 2026-12-21

- Welcome new paid members even when the bot missed a role change. Approve existing eligible members together in Memberships.
- Restore all accounts covered by the current Discord tier and see conflicting roles by member name in Events.
- Apply automatic expiry to eligible household accounts, with one approval for unusually large groups.

## [0.40.0] - 2026-12-20

- Set up a first migration from one checklist. Connect Emby, pick a Jellyfin template and choose suggested library folders.
- Choose Discord servers, roles, channels and subscription bots by name after entering the bot token.
- Choose a different Jellyfin username when creating an account for a selected Discord member.
- Start with the shorter README and use the operator guide for advanced settings and recovery.

## [0.39.0] - 2026-12-20

- Enable daily history sync for selected migrated accounts or run it once from the Emby roster.
- Move one or several accounts to Jellyfin. Jellyport verifies a final live sync before turning off Emby access and notifying linked members.
- Restore Emby access from the same roster or resolve an interrupted change without repeating it.

## [0.38.0] - 2026-12-20

- Welcome paid members automatically when MEE6 gives them a tier role and they hold Verified Crewmember and Blackbeard ToS.
- Choose the roles by name in Settings. The bot sends each new password privately and imports history only for approved Emby owners.
- See the original operation in Memberships if onboarding needs attention.

## [0.37.0] - 2026-12-20

- Approve all ready Emby users in one action, including exact Discord usernames and covered household accounts such as `alex_2`.
- Review exceptions separately. Migrate without a Discord owner, edit a match or skip a user. The plan keeps your decisions across restarts.
- Open the original jobs after an interrupted bulk submission. Large plans run in groups of up to 100 users.

## [0.36.0] - 2026-12-20

- See each Emby user's migration progress, last successful sync and matching coverage on the roster.
- View paired Emby and Jellyfin accounts, Family status and account roles together on the household timeline.
- Keep approved relationships when a verified media server moves to another address.

## [0.35.0] - 2026-12-20

- Review migration destinations and optional Discord owners on one screen. Exact usernames and eligible numbered accounts appear as suggestions.
- Resume saved migrations after closing the browser or restarting Jellyport. Family status carries over to the corresponding Jellyfin account.
- Move history without editing a subscription. Activity now points to the account or operation that needs attention.

## [0.34.0] - 2026-12-20

- Try account setup and household migration with simulated Discord members and Stripe subscriptions in the local demo.
- See completed migrations and skipped titles separately. Verified accounts stay out of the retry list.
- Sign in through the local development UI with the same origin checks as the built app.

## [0.33.7] - 2026-11-24

- Remove the workspace-wide Operations tray. Follow jobs in Activity and recover pending submissions there when a response is lost.

## [0.33.6] - 2026-11-24

- Select the version number to see release notes, the release date, and the exact running commit.
- Continue merging played status and favorites when Jellyfin’s API documentation is unavailable and the history endpoint can be verified directly.
- See updates, skips, and matching coverage separately in migration reports. Backup and timing details are available on demand.
- Enable or disable a linked household across Emby and Jellyfin. After a tier downgrade, review which accounts are eligible before enabling them.
- Import the newest eligible Jellyfin database backup and recover the import status if the start response is lost.
- Validate saved backups by their database schema across Emby and Jellyfin upgrades.
- See whether a Discord DM was sent, rejected, or timed out in the operation report.
