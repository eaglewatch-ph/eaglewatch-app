// Which CI guards a given change is OBLIGED to report, derived from the same
// `paths:` filters the workflows themselves use.
//
// Every guard workflow in .github/workflows/ is paths-filtered, so a PR showing
// no red X has two very different meanings: the guard ran and passed, or the
// guard never ran at all. A migration PR whose replay job silently did not
// trigger looks exactly as green as one that replayed clean. Required status
// checks (branch protection on main, live since 2026-10-09 with enforce_admins)
// do not save us here: a path-filtered required check just hangs the PR forever
// on "Expected — waiting for status to be reported", so only the always-on
// checks below are required and the path-filtered ones stay this file's job.
//
// So both consumers below re-derive the obligation from the changed file list:
//   • scripts/merge-pr.mjs      — blocks the merge before it happens
//   • scripts/audit-merged-pr.mjs — records it when someone merged around the gate
//
// HOW A REGISTRATION SAYS WHEN IT IS OBLIGED (changed 2026-10-06). Exactly one of:
//
//   paths: [...]            — obliged when the PR touches one of these. The list is
//                             a copy of the workflow's `on.pull_request.paths`.
//   when: 'always'          — obliged on EVERY PR. The workflow has no path filter.
//   when: 'review-check'    — obliged on every PR while REVIEW_CHECK is true (below), never otherwise.
//                             Only `Cross-model review`, which pipeline-guards.yml posts only with
//                             .claude/pipeline.yml `ci.review_check: true` (added 2026-10-29).
//
// Why the second exists: GitHub branch protection (live since 2026-10-09)
// REQUIRES four of these checks — Static guards, Typecheck + Vitest, Test
// integrity, Hard-stop scan (plus Vercel's deployment status, which is not
// registered here). A required workflow behind a `paths:` filter
// never reports on a PR outside the filter, and a required check that never
// reports blocks the PR forever ("Expected — waiting for status to be reported").
// So required workflows must always report.
// An unrecognised `when` value is OBLIGED (fail closed) and is also a finding
// of Direction 7, so a typo cannot quietly un-oblige a check.
//
// `skipsDocsOnly: true` (only with `when: 'always'`) says the workflow's steps skip
// themselves on a docs-only PR (see isDocsOnly below) but the JOB still reports
// success. It does not change who is obliged — Typecheck + Vitest is owed on every
// PR, docs-only included, and a docs-only PR simply gets a fast green one. (Until
// 2026-10-07 there was a third kind, `when: 'not-docs-only'`, for a whole JOB that
// skipped and reported 'skipping'; moving the skip down to steps made it
// unnecessary, and the obligation on a docs-only PR is now the stronger one.) What the flag buys is Direction 8 of
// lint:checks, which then holds the workflow to the one shared classifier and to
// gating its steps on it — a skip that is wired wrong is a green check on a PR
// whose suite never ran.
//
// `reportedBy: 'status'` marks a registration whose name is a COMMIT STATUS
// context rather than a check run's job name (pipeline-guards.yml publishes
// "Test integrity" and "Hard-stop scan" through the statuses API). The merge gate
// has always read statuses next to check runs (selectLatestStatusPerContext), so
// verdictFor needs no change to judge one; what changes is how the registration is
// VALIDATED (Direction 2 cannot look for a job of that name — there is none) and
// that the freshness binding in merge-gate.mjs skips it (a status carries no job
// record to bind to, but is bound to the head by the API path it was posted to).
//
// KEEP THE `paths` LISTS IN SYNC with each workflow's `on.pull_request.paths` —
// verified by Direction 7 of check-expected-checks.mjs (`npm run lint:checks`),
// which also refuses a path filter on a workflow registered `always`,
// and a missing one on a workflow registered by paths. They
// are duplicated here rather than parsed out of the YAML at merge time on
// purpose: no YAML parser is a dependency of this repo, and a wrong parse would
// fail open. Direction 7's reader refuses any shape it does not know instead.

// Mirrors .claude/pipeline.yml `ci.review_check` (absent = false), kept in step by a test in
// scripts/__tests__/expected-checks.test.ts: the switch that makes pipeline-guards.yml post `Cross-model review`.
// Flipped together (pipeline revision Phase 5, 2026-11-03). Order: this switch first, then `pipeline protect` adds
// `Cross-model review` to branch protection — the other way round deadlocks, since pipeline-guards.yml reads the switch
// from main and would never post the status the protection demands, not even on the PR that turns it on.
export const REVIEW_CHECK = true

// How a registration's verdict reaches the merge gate: a check run (default) or a commit status. `Static guards` and
// `Typecheck + Vitest` omit the field and are check runs, so a consumer must never compare the raw field with 'check'.
// This file imports NOTHING on purpose: workflows check out the BASE branch's copy of it ALONE (datetime-webkit.yml's
// .base-classifier, checks.yml's docs-only classifier), so it must run without its neighbours. The lint matchers carry
// an identical copy for the same reason in reverse (a test pins that the two agree).
export function reportedByOf(reg) {
  return reg.reportedBy ?? 'check'
}

export const EXPECTED_CHECKS = [
  {
    // Includes check-employee-cohort-filter.mjs (lint:employee-cohort) and
    // check-request-now.mjs (lint:request-now, scans app/ page/layout files
    // plus the server render graph they import, types/ included),
    // blocking steps in this job; app/components/lib/scripts are covered below.
    //
    // ALWAYS-OBLIGED since 2026-10-06 (`when: 'always'`, no `paths`). This was
    // the widest path list in the registry — app/ components/ lib/ hooks/ types/
    // scripts/ supabase/migrations/ vercel.json .github/workflows/** CLAUDE.md
    // package.json — and static-guards.yml mirrored it in on.pull_request.paths.
    // Both are gone: branch protection REQUIRES this check, and a required
    // check behind a path filter never reports on a PR outside the filter, which
    // blocks that PR forever. So the workflow now runs on every PR and every PR
    // owes the report. The docs-only PR that used to skip it now pays ~20s.
    name: 'Static guards',
    workflow: '.github/workflows/static-guards.yml',
    when: 'always',
  },
  {
    // One job, three steps: `tsc --noEmit`, the react-hooks lint, then the full
    // Vitest suite. Until 2026-09-07 these were two workflows (typecheck.yml /
    // unit-tests.yml) and two registrations; they were merged to stop paying
    // `npm ci` twice per push. All steps always run, so the job is red if ANY
    // is.
    //
    // OBLIGED ON EVERY PR, docs-only included (`when: 'always'`; 2026-10-07 — it was
    // `not-docs-only` from 2026-10-06 until the separate `decide` job was folded into
    // this job's first steps). It used to be obliged on the UNION of two path lists (every .ts/.tsx
    // location, scripts/, supabase/migrations/, config and lockfiles, the root
    // .ts files enumerated by hand because matchesPath() understands only
    // `dir/**` and literals). That list is gone with the workflow's own
    // `pull_request.paths`: a required check cannot be path-filtered (see
    // static-guards.yml), and a filter that excludes "everything that is not
    // code" is a list nobody can keep complete — the old one had to be widened
    // every time a test started reading a new location.
    //
    // The cost lever moved from GitHub's trigger to a STEP-LEVEL skip: checks.yml's
    // first steps classify the PR's file list with isDocsOnly() below — the SAME
    // function, imported by scripts/ci-docs-only.mjs and checked out from the
    // BASE branch, not re-implemented in shell — and every later step is skipped
    // when the PR is docs-only. The jobs themselves still run and report SUCCESS, so
    // there is nothing for this registry to forgive: a docs-only PR is obliged
    // like any other and simply gets a quick green. (A skipped JOB reports
    // 'skipping', which is why the old shape needed the `not-docs-only` exemption
    // — and why a 'skipping' here now always means "draft-era, not yet verified".)
    // `skipsDocsOnly` makes Direction 8 verify the workflow still routes through
    // ci-docs-only.mjs and gates its steps on the answer.
    //
    // SHARDED 2026-11-03: this name is the checks.yml AGGREGATOR job (`checks`, hosted, ~10 s), which
    // needs the `unit` matrix (`Vitest (shard N/4)`, excused in NON_GATING_JOBS below), fails
    // unless every shard succeeded, and reports even when one is red. The decide step and Direction 8's
    // gating live in the shard job; the aggregator is what branch protection and the merge gate see.
    name: 'Typecheck + Vitest',
    workflow: '.github/workflows/checks.yml',
    when: 'always',
    skipsDocsOnly: true,
  },
  {
    name: 'Replay from zero',
    workflow: '.github/workflows/migration-replay.yml',
    paths: [
      'supabase/migrations/**',
      'supabase/config.toml',
      '.github/workflows/migration-replay.yml',
      'scripts/ci/supabase-start.sh',
      'scripts/check-relation-grants.mjs',
      'scripts/lib/relation-grant-invariant.mjs',
      'scripts/check-placeholder-history.mjs',
      'scripts/lib/placeholder-history-invariant.mjs',
      'lib/dmc/placeholder-history-inventory.json',
      'scripts/check-orphan-photo-refs.mjs',
      'scripts/lib/orphan-photo-ref-invariant.mjs',
      'lib/storage/orphan-photo-ref-inventory.json',
      'scripts/check-ai-grammar-read-all.mjs',
      'scripts/lib/ai-grammar-read-all-invariant.mjs',
      'scripts/check-catalog-checker-role.mjs',
      'scripts/lib/catalog-checker-invariant.mjs',
      'scripts/verify-sql-arms.mjs',
      'scripts/lib/sql-arms-containers.mjs',
      'scripts/lib/sql-arms-attempts.mjs',
      'scripts/lib/sql-arms-exec.mjs',
      'scripts/lib/sql-arms-run-all.mjs',
      'scripts/lib/sql-arms-sentinel.mjs',
      'scripts/lib/sql-arms-shard.mjs',
      'scripts/lib/sql-arms-slots.mjs',
      'scripts/pipeline/lib/locks.mjs',
      'scripts/lib/sql-arms-frozen.mjs',
      'scripts/lib/sql-arms-cache.mjs',
      'scripts/lib/sql-arms-trace-child.mjs',
      'scripts/lib/sql-arms-completeness.mjs',
      'scripts/lib/sql-arms-step.mjs',
      'scripts/verify-sql-arms-cached.mjs',
      'scripts/sql-arms/**',
      // pgTAP files (`supabase test db`, a step of the Replay job): a PR that
      // only adds or edits a .test.sql must still run the replay that executes it.
      'supabase/tests/**',
      // Test INPUT: two SQL arms read docs/audits/…/ci-catalog.json (see isDocsPath).
      'docs/audits/**',
      // The SQL arms' other inputs and the rule that lets local verify skip them
      // (scripts/lib/sql-arms-deps.mjs); the rollback .sql is test input too (see isDocsPath).
      'scripts/lib/sql-arms-deps.mjs',
      'scripts/sql-arms-ci-pass-key.mjs', // the CI pass lookup of the SQL arms shards
      'scripts/lib/store-groups-sql-fixture.mjs',
      'lib/movements/status-transitions.ts',
      'lib/option-lists/normalisation-cases.json',
      'lib/movements/attachment-ref.fixture.json',
      'lib/storage/media-ref.fixture.json',
      '__tests__/fixtures/sa-corrections/golden.json',
      'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql',
      'docs/rls/**',
      // Executable runbook SQL (the PR 1 restore file): sql-arms/20261009090300-pr1-restore.mjs runs it,
      // so a PR that edits only that file must still run the replay and the SQL arms.
      'docs/runbooks/*.sql',
      'scripts/snapshot-policies.mjs',
      'scripts/audit-rls-admin-tier.mjs',
      'scripts/lib/catalog-query.mjs',
      'scripts/lib/policy-snapshot.mjs',
      'scripts/lib/admin-tier-matchers.mjs',
      'scripts/lib/admin-tier-contract.mjs',
      'scripts/rls-admin-tier/**',
      'scripts/lib/rls-differential.mjs',
    ],
  },
  // The PostgREST embed probe (plan 2026-10-29-replay-parity-batch T2): replays the migrations and resolves every literal
  // `.from().select()` of app/ and lib/ on the replayed schema. Path list IDENTICAL to the workflow's `paths:` (Direction 7
  // enforces the mirror). NO `skipsDocsOnly`/docs-only skip: isDocsPath() classes docs/**/*.json as documentation, which
  // would let a PR that edits only docs/postgrest-embeds-baseline.json skip the probe. The path filters alone decide, and
  // every step of the job runs (scripts/__tests__/embed-probe-coverage.test.ts pins both).
  {
    name: 'Embed probe',
    workflow: '.github/workflows/embed-probe.yml',
    paths: [
      'app/**',
      'lib/**',
      'supabase/migrations/**',
      'supabase/config.toml',
      'scripts/check-postgrest-embeds.mjs',
      'scripts/lib/postgrest-embeds.mjs',
      'docs/postgrest-embeds-baseline.json',
      'package.json',
      'package-lock.json',
      '.github/workflows/embed-probe.yml',
      'scripts/ci/supabase-start.sh',
    ],
  },
  // The WebKit/Chromium parity gate for formatPhtDateTime (spec 2026-10-05 §4). Path list
  // IDENTICAL to the workflow's `paths:` (Direction 7 enforces the mirror).
  //
  // THIS NAME IS CARRIED BY THE REPORTER JOB (since 2026-10-09), not by the macOS job. The macOS run
  // (`WebKit date+time parity (macOS)`, ~10x Linux price) is skipped on a lockfile-only PR whose Playwright
  // version did not move, and a skipped job reports `skipping`, which the merge gate refuses for an obliged
  // check. So an ubuntu reporter job with `if: always()` carries the registered name and passes or fails by
  // webkitParityVerdict() (scripts/lib/webkit-parity-needed.mjs). `package.json` left this list the same day:
  // 0 of 29 dependency PRs in a month changed Playwright, and the lockfile (kept) is what pins it.
  // scripts/lib/webkit-parity-needed.mjs derives its "date/parity path" rule from THIS list minus the lockfile.
  {
    name: 'WebKit date+time parity',
    workflow: '.github/workflows/datetime-webkit.yml',
    paths: [
      'lib/datetime/**',
      'components/datetime/**',
      'scripts/lib/pht-element-entry.tsx',
      'scripts/lib/pht-element-hydration.mjs',
      'scripts/webkit-datetime-parity.mjs',
      'scripts/lib/datetime-parity.mjs',
      'scripts/lib/load-pht-datetime.mjs',
      'scripts/lib/load-pht-date-time.mjs',
      'scripts/lib/pht-date-time-entry.ts',
      'scripts/lib/pht-datetime-cases.mjs',
      // The decide job runs these (from the BASE branch's copy); a change to the skip rule re-proves itself.
      'scripts/webkit-parity-needed.mjs',
      'scripts/lib/webkit-parity-needed.mjs',
      '.github/workflows/datetime-webkit.yml',
      'package-lock.json',
    ],
  },
  // The second job of migration-replay.yml. Same workflow, same trigger, so
  // the path list is deliberately IDENTICAL to the one above — the two jobs
  // are obliged on exactly the same PRs, and a path added to the workflow's
  // `paths:` must land in both lists or one job goes quietly un-obliged.
  {
    name: 'SQL arms',
    workflow: '.github/workflows/migration-replay.yml',
    paths: [
      'supabase/migrations/**',
      'supabase/config.toml',
      '.github/workflows/migration-replay.yml',
      'scripts/ci/supabase-start.sh',
      'scripts/check-relation-grants.mjs',
      'scripts/lib/relation-grant-invariant.mjs',
      'scripts/check-placeholder-history.mjs',
      'scripts/lib/placeholder-history-invariant.mjs',
      'lib/dmc/placeholder-history-inventory.json',
      'scripts/check-orphan-photo-refs.mjs',
      'scripts/lib/orphan-photo-ref-invariant.mjs',
      'lib/storage/orphan-photo-ref-inventory.json',
      'scripts/check-ai-grammar-read-all.mjs',
      'scripts/lib/ai-grammar-read-all-invariant.mjs',
      'scripts/check-catalog-checker-role.mjs',
      'scripts/lib/catalog-checker-invariant.mjs',
      'scripts/verify-sql-arms.mjs',
      'scripts/lib/sql-arms-containers.mjs',
      'scripts/lib/sql-arms-attempts.mjs',
      'scripts/lib/sql-arms-exec.mjs',
      'scripts/lib/sql-arms-run-all.mjs',
      'scripts/lib/sql-arms-sentinel.mjs',
      'scripts/lib/sql-arms-shard.mjs',
      'scripts/lib/sql-arms-slots.mjs',
      'scripts/pipeline/lib/locks.mjs',
      'scripts/lib/sql-arms-frozen.mjs',
      'scripts/lib/sql-arms-cache.mjs',
      'scripts/lib/sql-arms-trace-child.mjs',
      'scripts/lib/sql-arms-completeness.mjs',
      'scripts/lib/sql-arms-step.mjs',
      'scripts/verify-sql-arms-cached.mjs',
      'scripts/sql-arms/**',
      // pgTAP files (`supabase test db`, a step of the Replay job): a PR that
      // only adds or edits a .test.sql must still run the replay that executes it.
      'supabase/tests/**',
      // Test INPUT: two SQL arms read docs/audits/…/ci-catalog.json (see isDocsPath).
      'docs/audits/**',
      // The SQL arms' other inputs and the rule that lets local verify skip them
      // (scripts/lib/sql-arms-deps.mjs); the rollback .sql is test input too (see isDocsPath).
      'scripts/lib/sql-arms-deps.mjs',
      'scripts/sql-arms-ci-pass-key.mjs', // the CI pass lookup of the SQL arms shards
      'scripts/lib/store-groups-sql-fixture.mjs',
      'lib/movements/status-transitions.ts',
      'lib/option-lists/normalisation-cases.json',
      'lib/movements/attachment-ref.fixture.json',
      'lib/storage/media-ref.fixture.json',
      '__tests__/fixtures/sa-corrections/golden.json',
      'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql',
      'docs/rls/**',
      // Executable runbook SQL (the PR 1 restore file): sql-arms/20261009090300-pr1-restore.mjs runs it,
      // so a PR that edits only that file must still run the replay and the SQL arms.
      'docs/runbooks/*.sql',
      'scripts/snapshot-policies.mjs',
      'scripts/audit-rls-admin-tier.mjs',
      'scripts/lib/catalog-query.mjs',
      'scripts/lib/policy-snapshot.mjs',
      'scripts/lib/admin-tier-matchers.mjs',
      'scripts/lib/admin-tier-contract.mjs',
      'scripts/rls-admin-tier/**',
      'scripts/lib/rls-differential.mjs',
    ],
  },
  // ── Commit STATUSES published by pipeline-guards.yml (added 2026-10-06) ──────
  //
  // The autonomous ship/verify pipeline's two tamper-proof guards. The workflow
  // runs on pull_request_target — so the workflow file, scripts/pipeline/ and
  // .claude/pipeline.yml all come from the BASE branch and a PR cannot change how
  // it is judged — and reports through the statuses API, because that is what
  // branch protection requires. Both are ALWAYS-obliged: a PR that never got
  // them is a PR the pipeline never judged, and "never judged" must read as a
  // block, not as nothing to see. That is the whole reason they are registered
  // here rather than excused in KNOWN_NON_GATES: an excused file owes no report,
  // so a PR on which pipeline-guards silently did not run would merge.
  //
  // TRANSITIONAL — read before wondering why every open PR is blocked. A
  // pull_request_target run uses the workflow file from the BASE branch, so a PR
  // opened before pipeline-guards.yml reached main has no statuses until its next
  // pull_request_target event (a push, close/reopen, marking ready, or adding and
  // removing a label). `npm run merge` reports it as "never reported"; trigger
  // an event and re-run.
  //
  // Registered against the workflow, not against a job: its only job is
  // `pipeline-guards`, a check run that is the PRODUCER of these two verdicts and
  // not a verdict of its own (see NON_GATING_JOBS below).
  {
    name: 'Test integrity',
    workflow: '.github/workflows/pipeline-guards.yml',
    when: 'always',
    reportedBy: 'status',
  },
  {
    name: 'Hard-stop scan',
    workflow: '.github/workflows/pipeline-guards.yml',
    when: 'always',
    reportedBy: 'status',
  },
  // The third pipeline-guards status (pipeline revision Phase 3b, 2026-10-29): `success` only when the newest
  // review-complete comment by an approver carries the content hash of this head (scripts/pipeline/ci-guards-run.mjs).
  // The workflow posts it only while .claude/pipeline.yml sets `ci.review_check: true`, so it is obliged only then
  // (`when: 'review-check'`, read through REVIEW_CHECK below): registered `always` while the switch is off, it would
  // block every `npm run merge` on a status nobody posts.
  {
    name: 'Cross-model review',
    workflow: '.github/workflows/pipeline-guards.yml',
    when: 'review-check',
    reportedBy: 'status',
  },
  // The merge-queue aggregator (2026-11): ONE always-reporting check for the gated workflows (replay, embed, webkit, e2e)
  // on a queue commit, so the queue requires a single name. It reports on every pull_request (success, so the PR carries
  // the required context and can be queued at all) and on merge_group (the real verdict). `since`: owed only to a caller that
  // asks (expectedFor's `baseHas` option) and only when the merge base has queue-gate.yml, so a PR that predates the file
  // owes nothing and `npm run merge` at PR level is unchanged. The
  // name is the job's (`gate` in queue-gate.yml). Directions 9–12 of lint:checks hold the queue's workflows to it.
  {
    name: 'Queue gate',
    workflow: '.github/workflows/queue-gate.yml',
    when: 'always',
    reportedBy: 'check',
    since: 'queue-gate.yml',
  },
  // The realtime channel-topic guard ('No static realtime channel topics',
  // formerly realtime-channel-guard.yml) is a step inside Static guards since
  // 2026-08. Its old path obligations (app/**, components/**, lib/**,
  // scripts/check-static-channels.mjs) are a strict subset of the Static
  // guards entry above, so the fold lost no coverage.
]

// A check in one of these states verified nothing, so it cannot satisfy an
// obligation. Only 'pass' can.
//
// 'skipping' used to satisfy too, on the theory that a job the workflow itself
// chose to skip (an `if:` that evaluated false) is a deliberate no-op. That
// was true of the tripwire jobs, which are never an obliged name anyway — and
// FALSE of the one case that matters: since 2026-09-07 the obliged workflows
// skip DRAFT PRs, so a 'skipping' entry on an obliged name is the run from the
// draft push, i.e. the suite did not run. PR #1109 merged on exactly that
// shape (2026-09-11): `gh pr checks` still showed the draft-era skip while
// the real `ready_for_review` run was in progress, and "skipping satisfies"
// let it through. After `gh pr ready` no obliged job legitimately skips —
// checks.yml, migration-replay.yml and static-guards.yml all run — so a skip
// on an obliged name is always "not yet verified", and it now blocks with an
// "ended in state 'skipping'" reason instead. The fix is to wait and re-run.
export const FAILING_BUCKETS = new Set(['fail', 'cancel'])
export const SATISFYING_BUCKETS = new Set(['pass'])

// Checks that DO report on a PR but must never block a merge.
//
// Registration and blocking are two different axes, and until now only the
// first existed: `check-expected-checks.mjs` has always recorded the intent —
// its KNOWN_NON_GATES entry for claude-code-review.yml reads "advisory
// commentary by nature; a merge must never depend on it" — while `verdictFor`
// below blocked on ANY red check regardless of registration. So the documented
// non-gate gated anyway. On 2026-08-25 an upstream installer flake in
// claude-code-action (#1290 — nothing wrong with any diff) turned `claude-review`
// red on every open PR and blocked every merge until it healed.
//
// Keyed by the name `gh pr checks` reports, which is a job's `name:` or, when it
// has none, its key under `jobs:` (claude-review has no `name:`).
//
// DELIBERATELY NARROW — this is NOT "everything in KNOWN_NON_GATES". e2e.yml is
// a non-gate because it is opt-in per PR, but when someone applies the `run-e2e`
// label a red E2E run is a real test failure and must keep blocking. The bar for
// entry here is that a red tells you nothing about the diff. Adding an entry is
// giving something permission to break silently, so `check-expected-checks.mjs`
// (Direction 3) refuses an entry that is also a registered gate, that names a
// job no workflow defines, or whose workflow is not itself a KNOWN_NON_GATE.
export const ADVISORY_CHECKS = new Map([
  [
    'claude-review',
    'AI review bot — advisory commentary by nature; a merge must never depend on it.',
  ],
])

// One entry per check name. The same head SHA can carry two runs of one job
// when a draft is marked ready: the draft-skipped run (bucket 'skipping') and
// the real one `ready_for_review` started. Should `gh pr checks` report both,
// the skipped one must not shadow the real verdict — a 'skipping' beside
// anything else is the stale copy. Between two real entries the later one
// wins (that is the order gh prints them in). Shared by both consumers so the
// merge gate and the post-merge audit read a check list the same way.
// ── Jobs excused INSIDE a gating workflow (Direction 5 of lint:checks) ─────
//
// KNOWN_NON_GATES (in expected-checks-matchers.mjs) excuses a whole FILE. This excuses a single JOB inside
// a file that is otherwise a gate — the granularity Direction 1 never had, and
// the reason it could not be made per-job before now.
//
// WHY THIS LIST HAS TO EXIST. A gating workflow does not consist only of
// gates. checks.yml holds three jobs and exactly one of them is the gate (it held
// a third, the `decide` dispatcher, until 2026-10-07; since 2026-11-03 the
// Vitest work runs in the `unit` matrix and the gate is the `checks`
// aggregator over it); the other two must never be obliged to report:
//
//   • `unit` (`Typecheck + lints`, `Vitest (shard N/4)`) — the five concurrent legs, covered by
//     the registered aggregate `Typecheck + Vitest` (see its entry below).
//   • `tripwire` — runs only `if: failure()` on main, to open an issue. On a
//     pull request it never runs at all, so an obligation to report it would
//     block every single merge, permanently.
//
// KEYED `<bare workflow filename>:<job name>` — bare filename to match
// KNOWN_NON_GATES' keying, and the job's `name:` or, when it declares none,
// its `jobs:` key. That is the same identity `reportedCheckNames()` produces,
// so an entry here and a registration in EXPECTED_CHECKS are directly
// comparable and Direction 6 can hold them against each other.
//
// ⚠️ A job that `uses:` a REUSABLE workflow reports to `gh pr checks` as
// `<caller job key> / <inner job name>`, not as the caller's key alone. The
// key here is the CALLER's, because that is what this file can see by reading
// the YAML. It does not matter for the two tripwire entries — they are excused,
// never matched against a reported name — but a reusable-workflow job that was
// ever promoted to a GATE would need its registration written the way `gh`
// spells it, not the way this key does.
//
// Every entry needs a reason, and Direction 6 (`nonGatingJobProblems`) holds
// this list to the same anti-rot discipline ADVISORY_CHECKS gets from
// Direction 3: an entry naming a job nothing defines, contradicting a
// registration, or sitting in a file that is already wholly excused is a
// finding rather than silent dead weight. An exemption that suppresses nothing
// while looking like it suppresses something is the exact failure this whole
// guard exists to prevent.
// LIVES HERE, not beside KNOWN_NON_GATES in expected-checks-matchers.mjs, for
// two reasons. It is REGISTRY DATA about gating workflows, the same kind of
// thing ADVISORY_CHECKS above is, and like ADVISORY_CHECKS it is rot-checked
// against the real workflow files rather than merely consulted. And this is the
// file the end-to-end harness in expected-checks-matchers.test.ts substitutes,
// so keeping it here lets those tests drive Directions 5 and 6 with fixture
// entries instead of measuring the three real ones against fixture workflows.
export const NON_GATING_JOBS = new Map([
  // queue-gate.yml (merge queue, 2026-11): the five jobs around the registered `Queue gate` aggregator. All of them are
  // in its `needs`, so a failure or a skip is read by `gate` (queue-gate-verdict.mjs) and turned into the one verdict;
  // none is a verdict of its own. Skipped on purpose when not owed, which a required name could not be.
  [
    'queue-gate.yml:decide',
    'Works out which gated workflows the queue commit owes (queue-gate-decide.mjs). Its outputs feed the four jobs below ' +
      'and `gate` fails unless it succeeded; it is not a verdict itself.',
  ],
  [
    'queue-gate.yml:replay',
    'The reusable migration-replay.yml run for a queue commit that owes it. Skipped when not owed; `Queue gate` requires ' +
      'it to be success when owed and skipped when not.',
  ],
  [
    'queue-gate.yml:embed',
    'The reusable embed-probe.yml run for a queue commit that owes it. Skipped when not owed; aggregated by `Queue gate`.',
  ],
  [
    'queue-gate.yml:webkit',
    'The reusable datetime-webkit.yml run for a queue commit that owes it. Skipped when not owed; aggregated by `Queue gate`.',
  ],
  [
    'queue-gate.yml:e2e',
    'The reusable e2e.yml run, only for a group with a member labelled run-e2e (or unreadable members). Skipped otherwise; ' +
      'aggregated by `Queue gate`.',
  ],
  [
    'pipeline-guards.yml:pipeline-guards',
    'The PRODUCER of the "Test integrity" and "Hard-stop scan" commit statuses, which ARE ' +
      'registered gates (reportedBy: status) — the job itself is not a third verdict. It is ' +
      'not hidden either: a red or cancelled `pipeline-guards` run still blocks the merge ' +
      '(verdictFor blocks on any red check that is not advisory), and its own last step ' +
      'turns an unfinished evaluation into an `error` status that blocks through the two ' +
      'registrations. The workflow is excused per-JOB here and not whole in ' +
      'KNOWN_NON_GATES because KNOWN_NON_GATES means "owes no report", which would let a ' +
      'PR on which the guards never ran merge.',
  ],
  [
    'checks.yml:tripwire',
    'Runs only `if: failure()` against main, to open a broken-main issue. It never runs on ' +
      'a pull request, so obliging it to report would block every merge forever.',
  ],
  [
    'checks.yml:${{ matrix.check }}',
    'The five concurrent legs of the `unit` job: "Typecheck + lints" (tsc and the lint guards) and the four ' +
      '"Vitest (shard N/4)" shards. Covered by the registered aggregate "Typecheck + Vitest" ' +
      '(checks.yml job `checks`), which needs them, fails unless every leg succeeded, and reports even when ' +
      'one is red. A red leg also blocks on its own (verdictFor blocks any red unregistered check), so nothing ' +
      'is hidden; registering the legs instead would oblige five names that must be renamed in step with the matrix.',
  ],
  [
    'datetime-webkit.yml:decide',
    'The ~10s ubuntu job that answers "does this PR need the macOS WebKit parity run?" (run=true|false). ' +
      'It is not a verdict and must not be obliged separately: the registered "WebKit date+time parity" ' +
      'reporter job needs it and fails when it did not succeed.',
  ],
  [
    'datetime-webkit.yml:WebKit date+time parity (macOS)',
    'The macOS job that actually drives WebKit. It is SKIPPED by design on a lockfile-only PR whose ' +
      'Playwright version did not move, and a skipped job reports `skipping` — which the merge gate refuses ' +
      'for an obliged check. So the obligation sits on the always-running reporter job named ' +
      '"WebKit date+time parity", which fails unless this job succeeded whenever decide said it was needed.',
  ],
  [
    'embed-probe.yml:tripwire',
    'Same shape as checks.yml:tripwire — `if: failure()` on the nightly schedule only, opens the ' +
      'broken-main:embed-probe issue. Never runs on a pull request.',
  ],
  [
    'static-guards.yml:tripwire',
    'Same shape as checks.yml:tripwire — `if: failure()` on main only, opens the ' +
      'broken-main issue. Never runs on a pull request.',
  ],
  [
    'migration-replay.yml:SQL arms (shard ${{ matrix.shard }}/8)',
    'The eight parallel shards of the SQL arms (scripts/lib/sql-arms-shard.mjs). Covered by the ' +
      'registered aggregate "SQL arms", which needs them, fails unless all eight succeeded, and ' +
      'reports even when one is red. A red shard also blocks on its own (verdictFor blocks any ' +
      'red unregistered check), so nothing is hidden; registering the shards instead would oblige ' +
      'eight names that must be renamed in step with the matrix size.',
  ],
  [
    'migration-replay.yml:SQL arms pass lookup',
    'Decides only whether a SQL arms shard may SKIP (scripts/sql-arms-ci-pass-key.mjs --find); it ' +
      'proves nothing itself. A failed or skipped lookup only means "no proof", and the shards then ' +
      'run in full under the registered aggregate "SQL arms". A red lookup still blocks on its own ' +
      '(verdictFor blocks any red unregistered check). Runs on pull_request only.',
  ],
  [
    'migration-replay.yml:tripwire',
    'Same shape as static-guards.yml:tripwire — files the broken-main:migration-replay issue ' +
      'when "Replay from zero" or "SQL arms" fails in a run on main (the weekly schedule, or a ' +
      'dispatch on main). Never runs on a pull request.',
  ],
  [
    'migration-replay.yml:clear',
    'The green half of that tripwire: closes the broken-main:migration-replay issue when both ' +
      'jobs passed in a run on main. A job rather than a step because there are two guard jobs. ' +
      'Never runs on a pull request.',
  ],
])

// ── Judging check RUNS ourselves instead of trusting `gh pr checks` ─────────
//
// `gh pr checks` de-duplicates runs that share a name by keeping the one with
// the latest `startedAt` (eliminateDuplicates in gh's pkg/cmd/pr/checks). On a
// TIE it keeps whichever it saw last, which is arbitrary — and a tie is exactly
// what a draft -> ready transition can produce. PR #1247, head ae35c1a0
// (2026-09-30): both "SQL arms" runs started at 08:28:59Z —
//   draft run  (suite 99362578153)  completed 08:28:50Z  conclusion skipped
//   ready run  (suite 99362608684)  completed 08:31:27Z  conclusion success
// `gh pr checks` handed back the skipped one, so collapseByName (which already
// prefers a non-skipping entry over a skipping one) never SAW the success, and
// the gate refused with "SQL arms ended in state 'skipping'" until an empty
// commit forced a new head. Nothing downstream can repair a row that was
// dropped before it arrived, so the decision moves here: the gate reads every
// check run for the head SHA (GET commits/<sha>/check-runs?filter=all) and
// picks per name itself.
//
// THE RULE, per check name, among runs whose head_sha is the PR's head:
//   1. among COMPLETED runs, REAL results (anything but skipped / neutral) form
//      the preferred tier; only if there is no real result does a skip count.
//      Same-name runs across suites are real (`tripwire` x3, `Decide whether to
//      run` x2 on #1247's head), and a later skip must never shadow an earlier
//      failure (a hidden red merges) or an earlier pass (a spurious block) —
//      the invariant collapseByName has always held, kept here;
//   2. within the tier the latest run wins, ordered by completed_at (ties:
//      started_at, then id). completed_at, not started_at — started_at is what
//      tied above, and a fail followed by a real pass (a re-run) is a pass;
//   3. unless a run that has NOT completed (queued / in_progress / waiting /
//      pending) started at or after that winner: then it is the newest word on
//      the check and the check is PENDING. A re-run must never be hidden behind
//      an older pass. A not-completed run that started BEFORE the winner is a
//      zombie the newer run superseded; it is ignored so a stuck record cannot
//      hang a merge forever. The winner's start is min(started_at, completed_at):
//      a skipped run can carry started_at AFTER completed_at (#1247's draft skip:
//      started 08:28:59, completed 08:28:50), and an in-progress ready run that
//      started in between is newer than that skip, not a zombie.
// Runs for any other SHA are dropped, so a previous head's green can never
// stand in for this head's checks.
//
// LEGACY COMMIT STATUSES are a separate API: `gh pr checks` showed them beside
// check runs (Vercel's deploy is one) and a red one blocked. selectLatestStatusPer
// Context below reads them back in — the latest per context, by created_at.

/** gh's bucket vocabulary, derived from a check run's status + conclusion. */
export function bucketForRun(run) {
  if (run.status !== 'completed') return 'pending'
  switch (run.conclusion) {
    case 'success':
      return 'pass'
    case 'skipped':
    case 'neutral':
      return 'skipping'
    case 'cancelled':
      return 'cancel'
    // failure, timed_out, action_required, stale, startup_failure — and any
    // conclusion GitHub adds later: an unrecognised result must not pass.
    default:
      return 'fail'
  }
}

const startedMs = (r, whenMissing) => {
  const t = Date.parse(r.started_at ?? '')
  return Number.isNaN(t) ? whenMissing : t
}
const completedMs = (r) => {
  const t = Date.parse(r.completed_at ?? '')
  return Number.isNaN(t) ? -Infinity : t
}
// Newest completed run last: completed_at, then started_at, then id.
const byCompletion = (a, b) =>
  completedMs(a) - completedMs(b) || startedMs(a, -Infinity) - startedMs(b, -Infinity) || (a.id ?? 0) - (b.id ?? 0)

/**
 * Raw check runs (the REST API shape) -> one `{ name, bucket, state, link }`
 * row per check name, the shape `gh pr checks --json name,bucket,state,link`
 * gives the rest of the gate. See the block comment above for the rule.
 */
export function selectLatestRunPerCheck(runs, headSha) {
  const byName = new Map()
  for (const r of runs) {
    if (!r || typeof r.name !== 'string') continue
    if (headSha && r.head_sha !== headSha) continue
    const group = byName.get(r.name) ?? []
    group.push(r)
    byName.set(r.name, group)
  }
  const rows = []
  for (const [name, group] of byName) {
    const completed = group.filter((r) => r.status === 'completed')
    const real = completed.filter((r) => r.conclusion !== 'skipped' && r.conclusion !== 'neutral')
    const tier = (real.length ? real : completed).sort(byCompletion)
    const latestDone = tier[tier.length - 1]
    const open = group
      .filter((r) => r.status !== 'completed')
      // A run with no started_at yet is as new as it gets.
      .sort((a, b) => startedMs(a, Infinity) - startedMs(b, Infinity) || (a.id ?? 0) - (b.id ?? 0))
    const newestOpen = open[open.length - 1]
    const pick =
      newestOpen && (!latestDone || startedMs(newestOpen, Infinity) >= Math.min(startedMs(latestDone, -Infinity), completedMs(latestDone)))
        ? newestOpen
        : latestDone
    if (!pick) continue
    rows.push({
      name,
      bucket: bucketForRun(pick),
      state: String(pick.status === 'completed' ? (pick.conclusion ?? 'unknown') : pick.status).toUpperCase(),
      link: pick.details_url ?? pick.html_url ?? '',
    })
  }
  return rows
}

// gh's mapping for a commit status: success -> pass, pending -> pending,
// failure / error (and anything unrecognised) -> fail.
const STATUS_BUCKETS = { success: 'pass', pending: 'pending', failure: 'fail', error: 'fail' }

// ── Whose word counts for a pipeline status (added 2026-10-06, security review; provenance moved to the vendored module 2026-10-08) ──
//
// A commit status is the weakest thing the gate reads. ANY token that can write
// the repo — the owner's own, which the agent shell holds — can post
// `gh api repos/<o>/<r>/statuses/<sha> -f state=success -f context="Hard-stop scan"`,
// and `selectLatestStatusPerContext` used to take the newest status per context
// without asking who posted it. So for a context a registration says is a
// pipeline verdict (reportedBy: 'status'), these must hold before a status
// counts, and all fail CLOSED (an untrusted status is simply not there, which
// the gate reports as "never reported" — a block):
//
//   1. CREATOR (this file: partitionStatuses). `creator.login` is `github-actions[bot]`.
//      A status a person or a PAT posted is ignored AND named in a warning. Ignored
//      rather than "also blocks when red": the real workflow's own status then stands,
//      a spoofed `success` can never satisfy, and a spoofed `failure` cannot take the
//      gate over either.
//   2. EVERYTHING ELSE is the vendored scripts/pipeline/lib/guard-provenance.mjs — the one
//      implementation, shared with the pipeline's own orchestrator and final gate; EW has no
//      copy of these rules (checks-read.mjs only adapts `gh` to it, makeProvenanceVerifier).
//      The status's target_url must be an Actions run of THIS repository that
//        * ran .github/workflows/pipeline-guards.yml on `pull_request_target`
//          (that event reads the workflow FILE from the PR's BASE branch, so an agent can push a
//          branch x with an edited workflow and open a PR into x on the same head sha: the run
//          posts bot-authored success statuses; the creator proves nothing about which copy ran),
//        * is attempt 1 (a re-run can execute an OLDER guard revision and post a fresh success
//          over a newer failure, so re-runs never count),
//        * ran from a commit that is main or an ancestor of it,
//        * is ABOUT this verdict: lists this PR at this head sha with base `main` (an empty list,
//          as for a fork PR, is untrusted) — target_url is chosen by whoever posts, so a spoof can
//          point at ANY genuine run, and this plus the next rule is what ties it to one,
//        * was running when the status was posted (run created_at - 10s <= status.created_at <=
//          updated_at + 10s),
//      and, for a `success` status, the VERDICT ARTIFACT of that run
//      (`pipeline-verdict_v1_<head>_<integrity>_<hardstops>[_<label>_<login>]`, uploaded only by
//      the genuine job) must say success for this context's check. That closes the old residual
//      where a concurrent spoofing run posted success pointing at a genuine run of the SAME PR and
//      head that was still in progress: such a run's own verdict is whatever it really judged, and
//      a run with no artifact (in progress, cancelled before the upload, deleted) fails closed.
//      A pending / failure / error status gets the run-level checks only: it can only BLOCK, an
//      in-progress run has no artifact yet, and a failure must never need one to count.
//   3. APPROVAL RECEIPTS. A `human-approved` label waives `needs-human` only with a verified
//      `pipeline-approval: human-approved` status ON THIS HEAD (checks-read.mjs
//      verifyApprovalReceipt: the same run checks, plus an artifact naming the label and the
//      approver). See merge-gate.mjs humanApproval.
//
// RESIDUALS. (a) The workflow on main is the trust anchor, so changing it changes the judge. Since
// 2026-10-09 branch protection with enforce_admins closes direct pushes to main (the owner's
// included), so such a change lands only through a PR, as an owner-merge hard stop. (b) The code of the
// genuine job is the trust anchor; a workflow with `actions: write` can only DELETE an artifact,
// which fails closed.
//
// A same-NAME CHECK RUN never stands in for one of these statuses. The gate merges check
// runs and statuses into one list by name, and a job called `Hard-stop scan` reporting
// success would otherwise replace the genuine (failing or missing) status. So for a
// `reportedBy: 'status'` name the verdict comes EXCLUSIVELY from verified commit
// statuses: a check run with that name is ignored with a warning — except a FAILED or
// CANCELLED one, which is kept and blocks (the fail-safe direction: a red job of that
// name can stop a merge, never allow one). Direction 2b of check-expected-checks.mjs
// also refuses any workflow that defines a job with such a name.
//
// And the verdict is the LATEST trusted status per context, judged on its own: if that
// one fails provenance or binding the context is untrusted (blocked) — there is no
// falling back to an older status that verifies, which a rerun of the same run id
// would otherwise exploit (older success kept, newer failure/pending discarded).
//
// Statuses on every OTHER context (Vercel's deploy) are untouched.
export const TRUSTED_STATUS_CREATOR = 'github-actions[bot]'

/** context -> the workflow path registered for it, for every `reportedBy: 'status'` registration. */
export function guardedStatusContexts(checks = EXPECTED_CHECKS) {
  return new Map(checks.filter((c) => c.reportedBy === 'status').map((c) => [c.name, c.workflow]))
}

/**
 * Split raw statuses into the ones that may count and the ones ignored for a
 * guarded context because someone other than the Actions bot posted them.
 * Unguarded contexts are always kept. Pure.
 */
export function partitionStatuses(statuses, guarded = guardedStatusContexts()) {
  const trusted = []
  const ignored = []
  for (const x of statuses) {
    if (x && guarded.has(x.context) && x.creator?.login !== TRUSTED_STATUS_CREATOR) {
      ignored.push({ context: x.context, creator: x.creator?.login ?? null, state: x.state })
    } else {
      trusted.push(x)
    }
  }
  return { trusted, ignored }
}

/** The warning line for an ignored status. */
export function ignoredStatusWarning(i) {
  return (
    `ignored a "${i.context}" status (${i.state}) posted by ${i.creator ? `"${i.creator}"` : 'an unknown creator'}, ` +
    `not ${TRUSTED_STATUS_CREATOR} — only the Actions run may speak for a pipeline guard.`
  )
}

/**
 * Raw commit statuses (GET commits/<sha>/statuses, newest first, history per
 * context) -> one `{ name, bucket, state, link }` row per context: the latest by
 * created_at (ties: id). For a guarded context only statuses by the Actions bot
 * are candidates (see above), so a later spoofed status cannot shadow a real one.
 */
export function selectLatestStatusPerContext(statuses, guarded = guardedStatusContexts()) {
  return [...latestRawStatusPerContext(statuses, guarded).values()].map((x) => ({
    name: x.context,
    bucket: STATUS_BUCKETS[x.state] ?? 'fail',
    state: String(x.state ?? 'unknown').toUpperCase(),
    link: x.target_url ?? '',
  }))
}

/**
 * The newest creator-trusted status per context, as the RAW API object (context ->
 * status). Newest = created_at, ties by id. The provenance check in checks-read.mjs
 * judges exactly THIS one per guarded context: if the latest trusted status fails
 * provenance the context is untrusted — it must never fall back to an older status
 * that happens to verify (a rerun's newer failure/pending would otherwise be hidden
 * behind the earlier run's success).
 */
export function latestRawStatusPerContext(statuses, guarded = guardedStatusContexts()) {
  const latest = new Map()
  for (const x of partitionStatuses(statuses.filter((y) => y && typeof y.context === 'string'), guarded).trusted) {
    const prev = latest.get(x.context)
    const t = Date.parse(x.created_at ?? '')
    const pt = prev ? Date.parse(prev.created_at ?? '') : -Infinity
    if (!prev || (Number.isNaN(t) ? -Infinity : t) > (Number.isNaN(pt) ? -Infinity : pt) ||
      ((Number.isNaN(t) ? -Infinity : t) === (Number.isNaN(pt) ? -Infinity : pt) && (x.id ?? 0) > (prev.id ?? 0))) {
      latest.set(x.context, x)
    }
  }
  return latest
}

export function collapseByName(checks) {
  const byName = new Map()
  for (const c of checks) {
    const prev = byName.get(c.name)
    if (prev && c.bucket === 'skipping' && prev.bucket !== 'skipping') continue
    byName.set(c.name, c)
  }
  return [...byName.values()]
}

// The workflows use three glob shapes: a `dir/**` prefix, a literal path, and a single-directory
// `dir/*.ext` (GitHub's `*` never crosses a `/`; used for docs/runbooks/*.sql).
export function matchesPath(pattern, file) {
  if (pattern.endsWith('/**')) return file.startsWith(pattern.slice(0, -2))
  if (pattern.includes('*')) {
    const escape = (part) => part.replace(/[.+?^${}()|[\]\\]/g, (c) => '\\' + c)
    return new RegExp('^' + pattern.split('*').map(escape).join('[^/]*') + '$').test(file)
  }
  return file === pattern
}

// ── What "docs-only" means — ONE definition, one consumer ───────────────────
//
// A PR is DOCS-ONLY when it changed at least one file and EVERY path it touches is
// under `docs/` or ends in `.md` — EXCEPT `CLAUDE.md`, which is code here:
// scripts/__tests__/claude-md-matchers.test.ts reads the real CLAUDE.md and
// scripts/check-claude-md.mjs enforces its structure, so editing it can turn the
// suite red. (Any other CLAUDE.md, e.g. a nested one, is just a markdown file.)
// Also code: any non-markdown file under `docs/audits/` (see below), and any `.sql` file anywhere
// (docs/runbooks/*.sql is executed by a SQL arm).
//
// Its one consumer is scripts/ci-docs-only.mjs — what checks.yml's `decide` step
// runs, checked out from the BASE branch (trusted code, never the PR's) so the
// workflow has no second copy of this rule in shell to drift from it. (Until
// 2026-10-07 expectedFor() below was a second consumer, exempting a docs-only PR
// from Typecheck + Vitest because the workflow skipped the whole job; the job now
// reports success on a docs-only PR, so the merge gate and the audit no longer
// need to know what "docs-only" means. If you want another copy, import this one.)
//
// What the rule gates is therefore only COST — a docs-only PR skips the suite — and
// a rule that is too loose silently skips the suite on a code PR. That is why every
// failure below is "not docs-only".
//
// RENAMES. A renamed file is TWO paths: the file's new name and its old one
// (`previous_filename` in the REST API). A rename of app/x.ts to docs/x.md leaves
// the code without its file, which is a code change. So an item may be a string
// or `{ filename, previous_filename? }`, and every name it carries must be docs.
//
// FAIL CLOSED, everywhere it could be wrong:
//   • an EMPTY list is not docs-only — a diff nobody could read must run the suite;
//   • a non-string, empty or otherwise unreadable entry is not docs-only;
//   • the caller additionally refuses a list it knows to be INCOMPLETE (a PR with
//     more files than the API returned: ci-docs-only.mjs's --expect-count).
// Under `docs/` any file counts — images, JSON, HTML ship reports — because
// nothing the suite reads lives there, with ONE exception: `docs/audits/` is
// TEST INPUT. Two SQL arms (scripts/sql-arms/20260916-ci-supervisor-scope.mjs and
// 20260918190000-ci-stats-guard-days.mjs) read
// docs/audits/2026-09-16-grant-drift/ci-catalog.json, so a PR that changes only
// that file changes what the suite proves. Under `docs/audits/` therefore only
// `.md` files are docs; anything else there is code, and `docs/audits/**` is also
// on the Replay / SQL arms path lists so such a PR runs both.
//
// One more test input lives under docs/ and is named exactly (not by directory):
// docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql, an operational
// rollback script that a SQL arm loads (scripts/sql-arms/20261006170100-store-group-names-activate.mjs).
// It is not documentation, so a PR that changes only it is NOT docs-only; it is also
// on both SQL path lists above. scripts/lib/sql-arms-deps.mjs lists it as a dependency.
const CODE_UNDER_DOCS = 'docs/audits/'
const CODE_DOCS_FILES = new Set(['docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql'])

export function isDocsPath(file) {
  if (typeof file !== 'string' || file === '') return false
  if (file === 'CLAUDE.md') return false
  if (CODE_DOCS_FILES.has(file)) return false
  // Executable SQL under docs/ (docs/runbooks/…-restore.sql is run by a SQL arm) is code, not docs.
  if (file.endsWith('.sql')) return false
  if (file.startsWith(CODE_UNDER_DOCS)) return file.endsWith('.md')
  return file.startsWith('docs/') || file.endsWith('.md')
}

export function isDocsOnly(files) {
  if (!Array.isArray(files) || files.length === 0) return false
  for (const item of files) {
    if (typeof item === 'string') {
      if (!isDocsPath(item)) return false
      continue
    }
    if (!item || typeof item !== 'object') return false
    if (!isDocsPath(item.filename)) return false
    // previous_filename is absent (undefined) or null for a non-rename; any
    // other value must be a docs path too.
    if (item.previous_filename != null && !isDocsPath(item.previous_filename)) return false
  }
  return true
}

/**
 * The registrations a PR is obliged to see report, from its changed paths.
 * `reviewCheck` is whether the Cross-model review status is owed. Callers that judge a merge pass the policy
 * in force on the BASE branch (scripts/lib/review-check-policy.mjs): the status is posted by a workflow that
 * reads main's ci.review_check, not this checkout's. Omitted, the local REVIEW_CHECK mirror decides.
 * @param {(string | { filename?: string, previous_filename?: string })[]} changedFiles
 * `baseHas(path)` says whether the merge base (the queue commit's first parent) has a file. A registration with `since`
 * is owed ONLY when the caller passes `baseHas` and it answers true for that file: the queue's own judges (the merge
 * audit of a queue merge) ask; `npm run merge` on a PR head does not, and judges the PR exactly as it did before the queue
 * existed (`Queue gate` is enforced where it matters: GitHub requires it to enqueue, the gate verdict and the audit read it).
 * @param {{ reviewCheck?: boolean, baseHas?: (path: string) => boolean }} [opts]
 */
export function expectedFor(changedFiles, { reviewCheck, baseHas } = {}) {
  // Path obligations see EVERY name a change carries: a renamed file touched its
  // old path too (a migration moved out of supabase/migrations/ still changed it).
  const touched = changedFiles.flatMap((f) =>
    typeof f === 'string' ? [f] : [f?.filename, f?.previous_filename].filter((p) => typeof p === 'string'),
  )
  return EXPECTED_CHECKS.filter((check) => {
    if (check.since !== undefined && !(baseHas && baseHas(`.github/workflows/${check.since}`))) return false
    switch (check.when) {
      case undefined:
        return check.paths.some((p) => touched.some((f) => matchesPath(p, f)))
      case 'always':
        return true
      case 'review-check':
        return reviewCheck ?? REVIEW_CHECK
      default:
        // An unknown `when` is Direction 7's finding; until it is fixed, oblige.
        return true
    }
  })
}

function obligationText(exp) {
  if (exp.when === 'review-check') {
    return (
      `expected status "${exp.name}" never reported — with ci.review_check on, ${exp.workflow} publishes it on every ` +
      `PR, \`success\` only once a review-complete comment for this head is posted (the review loop's last step). ` +
      `Finish the cross-model review, then trigger a pull_request_target event (push, or add and remove a label). ` +
      `A review that did not run is not a review that passed.`
    )
  }
  if (exp.reportedBy === 'status') {
    return (
      `expected status "${exp.name}" never reported — ${exp.workflow} publishes it on every PR. ` +
      `If this PR was opened before that workflow reached main, it has none until its next ` +
      `pull_request_target event: push, close and reopen, or add and remove a label. ` +
      `A guard that did not run is not a guard that passed.`
    )
  }
  if (exp.when === 'always') {
    return (
      `expected check "${exp.name}" never reported, but it is obliged on every PR ` +
      `(${exp.workflow}). A guard that did not run is not a guard that passed.`
    )
  }
  return (
    `expected check "${exp.name}" never reported, but these changes touch paths ` +
    `it guards (${exp.workflow}). A guard that did not run is not a guard that passed.`
  )
}

// Shared verdict for both consumers: given the obliged checks and what actually
// reported, return a list of human-readable blocking reasons (empty = clean).
export function verdictFor(expected, rawChecks) {
  const checks = collapseByName(rawChecks)
  const reasons = []
  for (const c of checks) {
    if (FAILING_BUCKETS.has(c.bucket) && !ADVISORY_CHECKS.has(c.name)) {
      reasons.push(
        `check "${c.name}" ${c.bucket === 'cancel' ? 'was cancelled' : 'failed'}` +
          (c.link ? ` — ${c.link}` : ''),
      )
    }
  }
  const byName = new Map(checks.map((c) => [c.name, c]))
  for (const exp of expected) {
    const got = byName.get(exp.name)
    if (!got) {
      reasons.push(obligationText(exp))
    } else if (!SATISFYING_BUCKETS.has(got.bucket) && !FAILING_BUCKETS.has(got.bucket)) {
      reasons.push(`expected check "${exp.name}" ended in state '${got.state || got.bucket}'.`)
    }
  }
  return reasons
}

// The red advisory checks `verdictFor` deliberately did NOT block on. Callers
// print these, because "does not block" must not become "is never mentioned" —
// swallowing them silently is how a review bot stays broken for weeks without
// anyone noticing it stopped reviewing.
export function advisoryFailures(checks) {
  return checks
    .filter((c) => FAILING_BUCKETS.has(c.bucket) && ADVISORY_CHECKS.has(c.name))
    .map((c) => ({
      name: c.name,
      bucket: c.bucket,
      link: c.link,
      why: ADVISORY_CHECKS.get(c.name),
    }))
}
