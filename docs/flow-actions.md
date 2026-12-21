# Administrator actions

Measured December 21, 2026 with Node 24.22.3. Each journey begins with an empty Jellyport data directory. The browser pairs Jellyfin, enters the public sign-in address, signs in, configures Discord, connects Emby, selects a template, accepts one library path and opens Migrate. The separate first migration without Discord skips the public address and bot.

The counter observes button clicks, links, disclosures, toggles, selection changes and one fill per field edit. It includes opening the mobile menu. It records only input kinds and counts. Reading, scrolling, waiting, upstream events and member actions cost no administrator inputs. These measurements assume the media servers, API keys, Discord server, roles, installed bot and any Stripe key already exist. They exclude setting up those external services.

## Setup

| Step | Actions | Total |
| --- | ---: | ---: |
| Pair Jellyfin, supply the member address and sign in | 8 | 8 |
| Connect Discord, select the admin role and enable creation, private delivery and expiry | 8 | 16 |
| Connect Emby, choose the template and one library path, open Migrate | 6 | 22 |

The Discord step uses one screen. The guild has unique role names matching the three configured tiers, Verified Crewmember and Blackbeard ToS. Each missing role selection adds one action. For the manual creation tests automatic creation stays off, so setup takes 21 actions.

## Journeys from empty

Each cell gives the additional inputs for that step and the cumulative total. Mobile Chromium and both iPhone WebKit orientations gave the same counts. Each new group starts with its own setup.

| Journey and step | Desktop | Mobile and iPhone |
| --- | ---: | ---: |
| First migration without Discord, including sign-in and setup | 16 total | 16 total |
| New member gains the final paid role and signs in | +0 = 22 | +0 = 22 |
| Existing Emby member, approve the owner | +2 = 24 | +2 = 24 |
| Same owner gains paid role and signs in after migration | +0 = 24 | +0 = 24 |
| Manual account with the member’s Discord username | +4 = 25 | +5 = 26 |
| Manual account with a custom name | +5 = 26 | +6 = 27 |
| Approve 89 Discord matches, create accounts and deliver 89 working logins | +1 = 23 | +1 = 23 |
| Migrate 100 existing exact Jellyfin matches | +1 = 23 | +1 = 23 |
| Same plan, skip one exception and approve the other | +2 = 25 | +2 = 25 |
| Migrate one Galleon primary | +1 = 23 | +1 = 23 |
| Add two differently named household members in slots 2 and 3 | +6 = 29 | +6 = 29 |
| Close report, open Users and find the household | +3 = 32 | +4 = 33 |
| Disable six linked accounts | +3 = 35 | +3 = 36 |
| Enable the same six accounts | +2 = 37 | +2 = 38 |
| Open Memberships and approve two existing members together | +2 = 24 | +3 = 25 |
| Open Events and the refused message’s operation | +2 = 26 | +2 = 27 |
| Resend to the intended member | +1 = 27 | +1 = 28 |
| Migrate one account, run final sync and disable Emby | +3 = 25 | +3 = 25 |
| Close the result to see the updated plan | +1 = 26 | +1 = 26 |
| Undo from the completed row | +2 = 28 | +2 = 28 |
| Start a migration that loses the create response | +1 = 23 | +1 = 23 |
| Open the operation and choose Check and continue | +2 = 25 | +2 = 25 |
| Open Stripe, save the key and sync 91 subscriptions, including 59 automatic links | +5 = 27 | +6 = 28 |
| Confirm the 20 proposals together | +1 = 28 | +1 = 29 |
| Link one of the 12 manual cases | +4 = 32 | +4 = 33 |

## Reproduce

Follow [browser setup](development.md#automated-interface-regressions). Run from the repository root with a free local demo port.

```sh
npm ci
npm run build
npm run test:e2e -- e2e/media-admin-actions.spec.ts e2e/media-admin-onboarding.spec.ts e2e/media-admin-plan.spec.ts e2e/media-admin-paid-matches.spec.ts e2e/media-admin-first-run.spec.ts
```

The [browser counter](../e2e/community-walk.ts) prints WORKFLOW rows and attaches the input lists. The first-run test reports login, throughSetup and total. The real bot connects to a local gateway and REST simulator. An uncached member already has both required roles when the paid role arrives. The private password must sign in to the correct synthetic Jellyfin account. For bulk delivery each recipient and each account must match once, and each destination must have both expected plays. The 100-account case separately exercises existing destinations. Provider fixtures supply synthetic people and activity. Jellyport settings, member links and migration approvals go through the interface.

## Earlier numbers

The v0.40.0 paid-onboarding test printed zero after invoking a service function. That figure cannot establish whether Discord triggered onboarding. The earlier bulk case covered existing accounts only. Earlier signed-in counts excluded setup and some began with billing links already saved. The [original first-run comparison](../scripts/baseline-bdc7d6b/FIRST_RUN.md) remains available for the separate first migration without Discord.
