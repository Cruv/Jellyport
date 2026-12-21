# Payment-triggered onboarding

This optional mode is off by default. Members cannot request, retrieve, regenerate or resend credentials. No member command, claim page, invite, public listener, password form or member access to administrator routes. The Discord bot delivers a private message to the eligible member. It never asks anyone for an Emby password.

## Trigger and delivery

Open **Discord** during first setup or **Settings → Discord → Connection**. Choose your server and confirm the two required roles and each paid tier. Jellyport suggests unique matches by role name. In Settings, select **MEE6 paid roles** if necessary. Supply the Jellyfin address members use when prompted. Turn on **Create Jellyfin accounts and DM login details** and save once. Set a default Jellyfin account role or template before provisioning.

The configured paid role is the payment evidence. MEE6 verifies payment upstream. Discord reports the roles held by a member and does not prove who assigned each role. Restrict assignment of the paid roles to MEE6 and trusted administrators. Anyone able to grant those roles can assert payment. There is no second Stripe lookup or dependency on a message in a channel.

Jellyport looks up the member in the configured server and requires every role below by saved Discord ID.

- The role mapped to the paid tier
- Verified Crewmember
- Blackbeard ToS

The roles can arrive in any order. Jellyport reads the current member list at connection, on reconnect, when you enable automation, after member changes and every five minutes. The first complete list puts people who already qualify together under **Memberships**. Use **Approve and welcome** once. New purchases then need no administrator action. A conflicting tier or a name already in use appears in **Memberships → Events**.

**Automatically disable expired memberships** applies to the household when the member leaves or loses a required role. On a downgrade, only accounts beyond the remaining allowance lose access. A conflicting tier requires review. A failed or incomplete list changes no accounts. A pass affecting two or more households and at least a quarter of active paid households waits for one approval. Changes to that list invalidate the approval. Family and complimentary access are exempt. Returning paid roles allow the administrator to restore covered access without automatically undoing individual disables.

Recheck payment and the three roles before provisioning and again before sending the onboarding DM. Use the approved allowance and existing account naming settings. Existing accounts retain passwords. Send the generated password only for a new account, along with its username, Jellyfin address and existing configured instructions for changing it.

| Risk | Control and regression |
| --- | --- |
| Wrong person or household | Require the same Discord member ID, exact guild and current paid tier role. Username similarity stays a proposal. Never transfer history without an approved Emby account link. Reject account collisions. |
| Stale evidence or lost roles | Require live membership and the three exact roles. Fail closed on unavailable, incomplete, contradictory or expired evidence. Recheck inside the workflow before account creation and delivery. Re-evaluate waiting signups when the missing evidence arrives. Preserve manual disables, Family and protected accounts. |
| Replay or uncertain delivery | Keep the existing activation cutoff, journal and recovery. Repeated events or restarts cannot create another account or repeat an uncertain DM. Require one approval for the initial group. Keep unresolved deliveries with the administrator. |
| Changed settings or server | Require the same approved guild, tier and role IDs and exact media account IDs or verified absence. Never substitute a same-named role. Stop work if authority changes. No mass access changes from setting these roles. |
| Credential exposure | Send only to the exact verified member by private DM. No password in logs, reports, channel messages or browser persistence. Keep encrypted administrator recovery under existing retention for failed delivery. |
| Workload and isolation | Verify up to 10,000 members per server in pages of 1,000, keep playback pacing and positive history readback, test only on synthetic adapters. No production settings or policies are changed by this implementation. |

Discord retains the DM. Anyone with access to the member’s message history may see the initial password. Members should follow the existing guide to change it. A role can change between a remote check and delivery. The final Discord read and sending a message are separate network operations. Use Memberships and Activity for failed operations. Successful private delivery removes the administrator recovery copy.
