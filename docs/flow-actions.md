# Administrator actions

Measured on December 20, 2026 with Node 24.22.3. Both scenarios begin on the signed-in Overview with media defaults and Discord configured. Desktop uses Chromium. The mobile count applies to mobile Chromium and both iPhone WebKit orientations.

| Scenario | bdc7d6b desktop | bdc7d6b mobile | Phase 0 desktop | Phase 0 mobile |
| --- | ---: | ---: | ---: | ---: |
| One existing household, two Emby accounts | 12 | 13 | 12 | 13 |
| One new subscriber, active Discord role | 4 | 5 | 4 | 5 |

- **Existing household.** Open Migrate, select alex and sam, preview, search for and select the differently named Discord owner, advance to billing, select and confirm the unlinked customer, advance to accounts, advance to review, and start. Stripe already has a synced subscription and mapped price. Both new accounts must receive the matching played history.
- **New subscriber.** Open Create account, search for the member, select them, and create the account. The member has the required role before the scenario starts.

The endpoint is a recorded Discord delivery for each account to its intended recipient. The baseline adapter also compares the generated password with the one used for creation. The browser counts activations, toggles, changed selections and one fill per field edit, including the mobile navigation drawer. It records only input categories. Sign-in, provider setup, scrolling, waiting, read-only verification and optional later cutover are outside these counts. Member sign-in remains unmeasured.

## Reproduce

Follow [the browser setup](development.md#automated-interface-regressions) and run from the repository root.

```sh
npm run build
npm run test:e2e -- e2e/media-admin-actions.spec.ts
```

The [action scenarios](../e2e/media-admin-actions.spec.ts) print counts, attach input categories and enforce profile limits. The same gestures run against the baseline synthetic providers and the extended demo. Each test starts a fresh server with temporary storage on loopback.

To reproduce the original numbers, copy the spec from the v0.34.0 tag into an isolated checkout of `bdc7d6b`, build that checkout and run only the baseline providers there.

```sh
npm run test:e2e -- e2e/media-admin-actions.spec.ts --grep baseline
```

## Single-page review

The original baseline included two actions to identify and confirm an unlinked Stripe customer. To compare the same inputs with billing handled separately, the following run starts with the Crew customer already linked in both revisions. Neither account has a Discord owner or a destination yet.

| Scenario | bdc7d6b desktop | bdc7d6b mobile | Phase 1 desktop | Phase 1 mobile |
| --- | ---: | ---: | ---: | ---: |
| Two Emby accounts, verified billing | 10 | 11 | 7 | 8 |
| New subscriber | 4 | 5 | 4 | 5 |

The seven desktop actions open Migrate, select two accounts, open the preview, fill the owner search, choose the member and start. The browser verifies the two exact links, delivery records and independent history results. The subscriber flow is unchanged. Mobile includes the navigation drawer.

Run the current spec with the commands above. To reproduce the prelinked baseline on Node 24.22.3, take the v0.34.0 action spec in the isolated baseline checkout and add the current `stripe.linkCustomer` call at the end of `prepare`. Remove only the two customer checkboxes from the original `migrate` gestures. Run the baseline command above. All four profiles were measured on December 20, 2026. This comparison excludes establishing a billing link. A new unverified subscription cannot authorize an additional account.

## Bulk plan

The same 102-person fixture has 100 exact Jellyfin matches and two unmatched users. The administrator starts on the signed-in Overview. The one-person comparisons start on Migrate with the account in view. The original wizard did not save skips.

| Task | bdc7d6b desktop | bdc7d6b mobile | Phase 3 desktop | Phase 3 mobile |
| --- | ---: | ---: | ---: | ---: |
| Migrate 100 exact matches | 10 | 11 | 2 | 3 |
| Approve one unmatched person | 5 | 5 | 1 | 1 |
| Skip one unmatched person | unavailable | unavailable | 1 | 1 |

Previously an administrator searched, set the page size to 50, selected both pages separately, opened the preview, advanced twice, and started the migration. Now the administrator opens Migrate and approves all ready accounts. The mobile navigation drawer adds one action. Each browser run verifies the exact submitted IDs, destination played flags and the untouched skipped account.

Run `npm run build` and `npm run test:e2e -- e2e/media-admin-plan.spec.ts` on Node 24. For the baseline, build a clean `git archive bdc7d6b` checkout with `npm ci` and `npm run build`. Copy [the baseline scenario](../scripts/baseline-bdc7d6b/media-admin-plan-baseline.spec.ts) and [its configuration](../scripts/baseline-bdc7d6b/playwright.config.ts) into a directory named `measurement` at that checkout's root. Run `npx playwright test --config measurement/playwright.config.ts` there. The baseline scripts use that revision's wizard and synthetic loopback fixtures. All four profiles were measured on December 20, 2026 with Node 24.22.3.

## Paid onboarding

Run `npm run build` and `npm run test:e2e -- e2e/media-admin-onboarding.spec.ts` on Node 24. The synthetic member gains a paid role first and then Verified Crewmember and Blackbeard ToS. The browser stays on Overview. Each scenario checks that the private message matches the generated sign-in accepted by the synthetic server, access is enabled, the recovery copy is gone and the browser made no administrative changes.

| Task after setup | bdc7d6b desktop / mobile | Paid roles desktop / mobile |
| --- | --- | --- |
| Create the new subscriber's account and deliver the password | 4 / 5 | 0 / 0 |
| Import history and deliver credentials for one previously approved Emby owner | No equivalent role trigger | 0 / 0 |

The one-time role configuration and any existing Emby owner approval precede measurement. The older two-account household measurement included choosing an owner. Its 10 / 11 actions do not form a like-for-like baseline for a single preapproved account. An unapproved owner still requires the administrator’s decision.

## Daily sync and cutover

From a visible migrated account, opening **Sync & cutover** and choosing the action costs two clicks for daily sync, cutover or undo. Closing the result adds one click. The original release had no equivalent scheduled or verified cutover action. Daily runs cost zero operator actions after opt-in.

Run `npm run build` and `npm run test:e2e -- e2e/media-admin-lifecycle-actions.spec.ts`. The four browser profiles check a fresh play on the final sync, persistence after reload, exclusion of a second ineligible account, one disable and one restore.

## First migration

The [first-run comparison](../scripts/baseline-bdc7d6b/FIRST_RUN.md) starts with an empty database and ends with verified played flags on a new Jellyfin account. It includes Jellyfin pairing, login, using a template, one path mapping and migration approval.

| Task | bdc7d6b desktop | bdc7d6b mobile | Guided desktop | Guided mobile |
| --- | ---: | ---: | ---: | ---: |
| First migration through Start migration | 23 | 24 | 16 | 16 |

Each baseline run needed a readiness refresh. If the old cache expired first, that removed one action. The new flow uses no Settings screens and requires no Discord IDs. The separate optional Discord scenario uses names from the simulated bot, with token entry masked. Run `npm run test:e2e -- e2e/media-admin-first-run.spec.ts e2e/media-admin-discord-setup.spec.ts` after building.

## Pick a different account name

The Create Account scenario starts at Overview with Discord already connected. The picked username takes 4 desktop or 5 mobile actions, unchanged from the original. Editing the prefilled Jellyfin name takes one additional field edit, for 5 desktop or 6 mobile actions. The original screen locked this field, so there is no equivalent single-flow baseline. Run `npm run test:e2e -- e2e/media-admin-actions.spec.ts` after building. The custom-name case checks the selected Discord ID, one new login, one private delivery and one durable job.
