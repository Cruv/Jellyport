# Development and delivery

This is the canonical development procedure. [AGENTS.md](../AGENTS.md) owns the
project boundaries, owner preferences and task routing. User documentation starts
in [README.md](../README.md); detailed operational procedures stay in their linked
guides. There are no additional repository-local AI-client instructions or skills.

## Start and choose scope

Check `git status --short`, the current revision and relevant recent commits before
editing. Identify owned and foreign changes. Inspect affected entrypoints and
complete functions as needed; search for relevant sections rather than loading
every guide. Implementation establishes behavior, while owner instructions and
documented safeguards establish policy. Preserve an ambiguous material safeguard
and record the specific uncertainty instead of silently removing it.

For the onboarding redesign, preserve the following twelve safeguards. A manual
review is required only where automation cannot preserve them. Remove redundant
steps and test the resulting behavior, including rejected or interrupted work.

1. Keep administrator authentication, CSRF, origin, hostname and pairing checks. Member actions have no access to admin routes.
2. Encrypt stored secrets and keep secrets, sessions and operator data out of logs, fixtures and commits.
3. Add only positive played and favorite flags, preserve newer activity and read back independently.
4. Skip ambiguous media and never infer media identity from a title.
5. Require proof for automatic identity links. Keep guesses as proposals until accepted.
6. Journal uncertain operations and never blindly replay them.
7. Bind destinations to reviewed IDs or expected absence.
8. Protect administrators and template accounts.
9. Keep billing evidence rules. Automation may disable access and must never delete accounts.
10. Upgrade operating data in place without requiring new links.
11. Respect the [source workload limits](performance-safety.md).
12. Obtain separate authorization for production deployments, live migration trials, production load tests and server restarts.

| Area                       | Entrypoints and useful references                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| API and lifecycle          | `server/index.ts`, `server/main.ts`, `server/startup.ts`, `server/service.ts`                                               |
| Interface                  | `frontend/src/main.tsx`, `frontend/src/App.tsx`, affected page and component tests                                          |
| History and identity       | `server/migration.ts`, `server/matching.ts`, `server/media.ts`, [capabilities](migration-capabilities.md)                   |
| Saved history              | `server/source-snapshots.ts`, `server/snapshot-helper.ts`, relevant reader/importer, [plugin guide](emby-plugin-backups.md) |
| Authentication and storage | `server/jellyfin-auth.ts`, `server/security.ts`, `server/store.ts`, [security review](security-review.md)                   |
| Delivery                   | `Dockerfile`, Compose examples, `.github/workflows/ci.yml`, `.github/workflows/docker-publish.yml`                          |

Keep one source for each procedure. README can summarize and link; other AI clients
should use AGENTS as their adapter target. Do not create skills, client files or
review layers without a concrete need. Unrelated feature ideas belong in the
existing [automation backlog](operator-guide.md#planned-automation-improvements), not in
the current task's acceptance conditions.

## Commands and isolated development

Use Node 24.15.0 or newer within the Node 24 release line, as specified by
`package.json`, and install the lockfile with `npm ci`.
The workflow regression tests also use Git, Bash and `jq`, as available on the
GitHub Ubuntu runners; install those tools before running that corpus locally.

For a synthetic local demo:

```sh
JELLYPORT_DEMO=true JELLYPORT_DATA_DIR=/tmp/jellyport-demo \
JELLYPORT_SECURE_COOKIE=false HOST=127.0.0.1 npm run dev
```

In a second terminal run `npm run dev:ui` and open `http://127.0.0.1:5173`.
The demo sign-in is `admin` / `demo-jellyport`; its simulated media servers reset
on restart and its settings are read-only. Choose a separate, unused data
directory. Demo startup refuses production data. Vite proxies `/api` to port 8000.

| Command                                   | Scope                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `npm run docs:check`                      | Repository Markdown links, local paths and heading anchors; no remote requests                   |
| `npm test -- tests-ts/matching.test.ts`   | Example focused Vitest run; substitute affected files                                            |
| `npm test`                                | Complete backend and React test corpus                                                           |
| `npm run test:e2e`                        | Typechecked desktop/mobile browser regressions against the current production build; build first |
| `npm run typecheck`                       | Backend and frontend types without building                                                      |
| `npm run build`                           | Typecheck, compile server and build production interface; do not also typecheck unchanged inputs |
| `HOST=127.0.0.1 npm start`                | Run an existing build; use the demo environment above for isolated checks                        |
| `npm audit --omit=dev --audit-level=high` | Current production dependency advisory check                                                     |
| `npm run benchmark:jellyfin-import`      | Optional full-scale synthetic Jellyfin ZIP import/index benchmark; accepts no external inputs     |
| `npm run benchmark:snapshots`             | Optional synthetic-only benchmark; accepts no production paths or URLs                           |

`npm run format` rewrites many code/config files. For a narrow edit use
`npx prettier --check <owned-files>` or `--write` on those files only; do not
reformat unrelated Markdown tables or foreign work. Finish owned changes with
`git diff --check` and a scope review.

### Automated interface regressions

`npm test` includes behavioral unit/component regressions for navigation, filtered
selections, stale recovery responses, independent saves, cancelled confirmations,
and failed-save retries. CI runs the full unit/component suite, production build
and dependency audit once on Node 24, then runs the four existing browser profiles
in parallel on separate Ubuntu VMs. Each profile keeps one worker, no retries and
its complete configured case selection. The unit suite compares the real
Playwright case inventory with the union of all four CI profile invocations;
missing profiles, duplicate cases or omitted cases fail verification.

Browser jobs restore the same immutable build by artifact ID, verify its workflow
run and revision, and install only their required Chromium or WebKit browser.
The required `test (24)` check succeeds only after scope validation, unit tests,
build, audit and every browser profile succeed. Failed, canceled, missing or
unexpectedly skipped dependencies cannot produce its runtime success marker.
A browser failure prevents image publication. Node 24 is the only supported runtime.

To run the browser suite locally:

```sh
npm run build
npx playwright install chromium webkit
npm run test:e2e
```

For a focused local rerun, append `-- --project=iphone-portrait` and the affected
spec path to `npm run test:e2e`. Run profiles serially on one development checkout;
the demo port and process-level fixtures are shared. CI parallelism comes from
separate VMs rather than increasing workers against that shared state.

The [Playwright suite](https://playwright.dev/docs/intro) checks all ten workspace
pages at desktop and mobile widths, document overflow, focused Settings tabs,
retained drafts, keyboard focus, pagination and filtering with large synthetic
directories, page/tab restoration after reload and browser Back/Forward,
sign-in/out, credential reveal, explicit migration approval, and reviewed
single/bulk activity deletion. Bookmark tests check that private fields are not
serialized and that returning to a view never replays an action.
Writable administration scenarios run isolated Fastify apps with temporary
storage and fake media, authentication and bot adapters. They verify persisted
mapping/role/account/membership outcomes, uncertain creation recovery and private
in-memory draft lifetime; they cannot target a production server.
It uses the built interface and real Jellyport API with simulated media servers.
These are behavioral and layout checks, not pixel-baseline comparisons or a
guarantee of support for every browser. A successful flow using a fake Stripe or
bot adapter does not verify the real provider's client, HTTP responses or permissions.

iPhone coverage uses Playwright's iPhone 16 Pro Max touch/mobile WebKit profiles:
the portrait screen is 440 × 956 CSS pixels with a 440 × 763 browser viewport,
and the landscape viewport is 838 × 390. The profile models browser space rather
than treating the entire phone screen as page content. Tests cover touch targets,
form sizing, navigation, key admin flows, orientation changes and reduced visible
height. Safe-area and keyboard-height simulations exercise layout behavior;
native iOS browser chrome and the software keyboard still require a physical
device check when investigating device-specific behavior.

The runner creates and removes its own temporary demo data, binds only to
`127.0.0.1:4179`, refuses to reuse an existing server, and ignores Jellyport
environment variables and `.env`. It accepts no production URL or backup path.
Browser requests outside that local origin fail the test. Each test has a fresh
browser context; synthetic session cookies remain in memory. No real users,
credentials, backups, media servers, or Discord messages are used.

Failures save synthetic-only screenshots and traces in ignored `test-results/`;
CI retains that evidence for seven days. Open a trace with
`npx playwright show-trace <trace.zip>`. Retries are disabled so an intermittent
failure stays visible. Fix the behavior or test synchronization rather than
relaxing safeguards or accepting a failed run.

## Verification proportional to risk

Reproduce an integration failure at the failing boundary before running broad QA.
For Stripe, first exercise the real Stripe client with representative raw HTTP
JSON, including omitted/expanded fields and error responses, then cover the
affected Jellyport API and wizard flow. Use sanitized synthetic HTTP fixtures;
when authorized, a read-only provider check can establish the current live response
shape without recording keys or customer data. A fake adapter bypasses that
boundary and cannot substitute for this regression or support a claim that live
Stripe verification works. Build and run the affected browser flow after the
boundary regression passes, then run broader checks when shared changes or the
release gates require them.

| Change                                              | Sufficient local evidence before delivery                                                                                                                                                                                                      |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Documentation or instructions only                  | Documentation check, affected links/paths/commands and routing, diff review. Exercise changed procedures against relevant scenarios. No product version, application build, benchmark, tag or deployment is needed.                            |
| Local behavior fix                                  | Regression reproducing the failure and affected tests; typecheck for TypeScript changes. Broaden when shared dependencies or failures justify it.                                                                                              |
| UI                                                  | Affected component/flow tests and typecheck. Inspect an owned local demo for visible interaction/layout changes; build when production bundling, entrypoints or assets are affected.                                                           |
| Shared matching, parser or history logic            | Complete affected fixture corpus, supported schema/version variants and adverse cases: ambiguous identity, malformed/oversized input, newer destination activity, reruns and cancellation as applicable.                                       |
| Persistence, authentication, security or public API | Complete affected compatibility/security corpus and meaningful adverse cases, plus the full suite and production build. Include upgrades, authorization/CSRF, safe errors, secret handling and crash/uncertain-operation cases where affected. |
| Containers or release workflows                     | Affected classifier/workflow checks, Compose validation and owned local container smoke when execution changes; preserve the full runtime CI and publisher gates below.                                                                        |

Fixtures must be synthetic. Authorized real-backup inspection uses private local
copies and fake destinations; never commit the data or silently turn it into a
production migration. [Workload safety](performance-safety.md) explains the live
source limits and the distinct authorization needed for production trials.

## Reuse evidence and bound review

Record a check's date, revision, command, relevant inputs and result. Reuse it while
the affected implementation, tests/fixtures, source data, configuration and runtime
environment still apply. Documentation edits do not invalidate unchanged parser
tests; parser changes invalidate their prior results. Lockfile/Node/platform changes
invalidate corresponding dependency/runtime evidence. Fresh advisory checks and
remote CI/publisher results have their own scope and time; a local pass does not
complete a pending remote check. Preserve original dates and benchmark limitations.
Never weaken assertions, refresh reviewed-input hashes or relabel old evidence to
make a check appear current.

Use independent review when it adds evidence, especially for security, data loss
or release gates. One scoped pass is normally enough; another reviewer, refutation
exercise or wider audit needs a specific unresolved risk or failure. Close findings
by fixing and verifying them or recording a bounded blocker. After a failed tool
attempt, try one justified retry or supported fallback, then report the remaining
limitation and continue independent work. Never bypass a protection to finish.

Work is complete when the cohesive outcome is implemented, affected contradictions
are resolved, sufficient checks pass, and remaining limitations are explicit.
Report unrelated findings without expanding the task into an open-ended audit.

## Merge and publication gates

Follow the commit/push/squash-merge preference in [AGENTS.md](../AGENTS.md). Stage
only owned paths. One cohesive outcome is one delivery boundary; do not require a
commit, product version, tag or release for every subtask. Product version changes
belong to intentional runtime releases, with `package.json` and its lockfile kept
consistent.

For an intentional release, run `npm version --no-git-tag-version <version>` and
add a top entry to the [changelog](../CHANGELOG.md). Use a heading in the form
`## [0.33.6] - 2026-11-24` with the release date and a short bullet for each
user-facing change. Include the version and changelog in the same reviewed pull
request. The publication workflow creates the Git tag, GitHub Release, and
matching container tag after the release revision passes its checks.

The workflows define the executable gates:

- Pull requests and pushes to `main` run `Checks`; feature-branch pushes do not
  duplicate the pull-request run. Superseded automatic runs for the same pull
  request or main branch are canceled. Manual dispatch remains full verification.
- Documentation-only changes run documentation validation. The required
  `test (24)` and `docker` checks remain present and cannot pass if
  that validation fails; they skip application work only for the explicit docs
  allowlist. Any code, script, configuration or workflow change gets full checks.
  Keep `docs/` assets exclusive to documentation; if runtime code begins consuming
  them, change the classifier and its tests before relying on this exemption.
- Runtime verification covers Node 24, the full suite, production build, dependency
  audit and all four browser profiles, plus Compose examples and
  demo/setup/secure-cookie/unprivileged container smoke. The `test (24)` aggregate
  joins the unit/build/audit and complete browser results; `docker` retains its
  separate required check. Documentation-only success requires successful scope
  validation and explicitly skipped runtime dependencies.
- Automatic publication requires a successful same-repository main-push check
  run for the exact current main commit **with full runtime verification**.
  Documentation-only validation cannot authorize an image. Manual publication
  requires full successful Checks for that exact main revision too.
- Native AMD64 and ARM64 candidates are tested by digest. Both tested digests
  must pass before promotion to `latest` and `sha-<full-commit-sha>`; do not rebuild
  between testing and promotion or replace a tested digest with a mutable tag.
- An intentional version release also publishes the `v<version>` image tag and
  a [GitHub Release](https://github.com/Cruv/Jellyport/releases) with its changelog
  entry. The release and its version tag stay pinned to the published revision
  as later main builds advance `latest`. The commit image tag identifies the
  build’s source revision. The manifest digest pins the exact image.

These gates prevent stale revisions, unverified runtime changes and untested image
promotion. They do not authorize production deployment, load tests, migration
trials or media-server restarts; the separate boundary remains in AGENTS. A blocked
check or publication remains a blocker, never a completed release.

If publication stops after reserving a version tag, inspect the failed run before
announcing the release. Rerun the failed publication while the reserved revision
is current main. If main has advanced, the tag identifies its reserved revision.
Use the next deliberate version to release from current main.

## Resume without rereading everything

For a long task or handoff, keep one small local `.codex/checkpoint.md` (ignored by
Git). Replace its current state instead of appending a diary. Include:

- Scope, branch and revision; owned/foreign edits and paused work.
- Completed checks with dates, inputs and results; pending or invalidated evidence.
- Specific unresolved issues, live process/tool/agent handles, and the next action.

On resumption read AGENTS and that checkpoint, verify working-tree/revision/handle
state, and reopen only the references relevant to the next action. Reconcile newer
owner instructions before continuing. Keep detailed historical evidence in Git,
the dated reviews and linked performance records; do not require their full reread.
