# First-run action count

Measured on December 20, 2026 with Node 24.22.3. Both runs start with an empty temporary database and the same synthetic Jellyfin authentication adapter. Each test binds its own loopback port. Browser actions run from the first Jellyfin URL entry through **Start migration**. The endpoint verifies that the same new Jellyfin account received all three matched plays, with 75% matching coverage.

| Journey | Chromium desktop | Chromium mobile | iPhone WebKit portrait | iPhone WebKit landscape |
| --- | ---: | ---: | ---: | ---: |
| `bdc7d6b` | 23 | 24 | 24 | 24 |
| Guided setup | 16 | 16 | 16 | 16 |

- The baseline took eight actions through sign-in including the template choice. Eight more opened **Manage**, filled Emby URL and key, opened **Path mapping**, added a row, filled both paths and saved Settings. Opening Migrate took one action on desktop and two with the mobile drawer. Each measured run showed **Check requirements again** after the save, so the operator clicked it once. Its visibility depends on the readiness cache. Selecting the user, previewing, advancing twice and starting took five more actions.
- Guided setup took seven actions through sign-in. Connecting Emby, choosing the template, accepting the proposed path and continuing took six. Selecting the user, previewing and starting took three.
- The observer records activation, toggle, changed selection or one edit per field. It never records input values. Neither run configures optional Discord, measures key creation outside Jellyport or counts scrolls, wait time or read-only assertions. A person who skips path mapping is doing a different task. The baseline required manual entry of the folder pair. Guided setup proposed the same pair.

Run from a checkout containing the guided setup and the Playwright browsers. Use an empty scratch directory for the old revision. Both runs use the Vite production build and the project's TypeScript test runner.

```sh
scratch=$(mktemp -d)
git archive bdc7d6b | tar -xf - -C "$scratch"
mkdir "$scratch/measurement"
cp e2e/first-run-fixtures.ts "$scratch/e2e/"
cp scripts/baseline-bdc7d6b/*.ts "$scratch/measurement/"
(
  cd "$scratch" &&
  npm ci --no-audit --no-fund &&
  npx vite build &&
  FIRST_RUN_BASELINE=1 npx playwright test --config measurement/first-run.config.ts
)
npm ci --no-audit --no-fund
npx vite build
npx playwright test --config scripts/baseline-bdc7d6b/first-run.config.ts
```
