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

To reproduce the original numbers, copy this Phase 0 spec into an isolated checkout of `bdc7d6b`, build that checkout and run only the baseline providers there.

```sh
npm run test:e2e -- e2e/media-admin-actions.spec.ts --grep baseline
```
