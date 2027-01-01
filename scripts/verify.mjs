// Generic verify runner: proves this repo works. pipeline-setup copies this file to scripts/verify.mjs and the project
// edits STEPS below; everything else is project-independent. It is what `verify.full` / `verify.quick` in
// .claude/pipeline.yml run, and `ship` and CI trust its report.
//   node scripts/verify.mjs                full run: every step, in order, stop at the first failure
//   node scripts/verify.mjs --quick        only steps marked quick:true (using quickCmd when a step has one)
//   node scripts/verify.mjs --only a,b     just those steps (report mode "partial"; never a substitute for a full run)
//   node scripts/verify.mjs --defer a,b    full run, but steps a,b are NOT run: reported skipped with skipKind "ci" (final-gate then needs a
//                                          GitHub CI proof for them; only steps in verify.deferrable_steps with a verify.ci_proof entry).
//                                          A deferred step's skipIf is still asked: "skip" stays a local skip, and a "run" whose reason
//                                          does not mean CI will run it (see DEFER_TO_CI_KINDS) is refused (exit 2) before any step runs.
//   node scripts/verify.mjs --list         print the steps
// Writes .verify/report.json (+ .verify/logs/<step>.log). Exit 0 all passed (or skipped), 1 a step failed, 2 refused or usage error.
// Each run also appends one JSON line to verify-runs.jsonl in the pipeline-state folder inside the home directory's .claude folder, the same folder for every Claude account (VERIFY_RUN_HISTORY=<path> moves it, =off or CI disables it; scripts/lib/verify-run-history.mjs).
// The report's `warnings` array ([{ step, message }]) holds advisories that never fail a run (see warnBefore / warnFile below).
// Safety: it refuses to run at all when a database variable (NEXT_PUBLIC_SUPABASE_URL, SUPABASE_URL, DATABASE_URL,
// POSTGRES_URL*, DIRECT_URL, SUPABASE_DB_URL, PGHOST, PGHOSTADDR; also a host=/hostaddr= inside a URL) points anywhere but
// localhost, in the environment, in a step's env or in a repo-root .env / .env.local / .env.test / .env.development file,
// because the db steps reset the database. Consecutive steps with the same
// lockGroup hold ONE machine-wide lock "<group>-<project>" so two worktrees never reset the same database at once.
// Libraries come from scripts/pipeline/lib (vendored by `pipeline vendor`).
//
// The `sql-arms` step (10-30 minutes of throwaway Postgres containers) is defined in scripts/lib/sql-arms-step.mjs: when a full local
// run skips it, which command it runs and which specs the local result cache may leave out. Design: docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md.
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from './pipeline/lib/config.mjs';
import { headSha, isClean, mergeBase, revParse, treeFingerprint } from './pipeline/lib/git.mjs';
import { withLock } from './pipeline/lib/locks.mjs';
import { runShell, runShellAsync } from './pipeline/lib/proc.mjs';
import { QUEUE_WAIT_FULL_MS, QUEUE_WAIT_QUICK_MS } from './lib/heavy-slots.mjs';
import { installSignalForwarding } from './lib/verify-signals.mjs';
import { SQL_ARMS_STEP } from './lib/sql-arms-step.mjs';
import { appendHistory, buildHistoryLine, historyPath } from './lib/verify-run-history.mjs';
import { shouldCheckStackFreshness, stackFreshnessWarnings } from './lib/pipeline-stack-freshness.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = 'eaglewatch'; // must match `project:` in .claude/pipeline.yml (names the dedicated Supabase and its lock)

// ---- EDIT THIS: the steps for this project ----------------------------------------------------------------------------
// name      unique, letters/digits/./_/- (it names the log file)
// cmd       shell command (POSIX sh, or cmd.exe on Windows); exit 0 = pass
// quick     true = also part of `--quick` (agents run that while iterating, so keep these fast: seconds, not minutes)
// quickCmd  cheaper command to use in quick mode instead of cmd (e.g. an incremental or changed-files-only variant)
// lockGroup 'db' = needs the dedicated local database; consecutive steps in one group run under a single lock
// env       extra environment: an object, or a function returning one (called just before the step starts)
// timeoutMs per-step limit (default 30 minutes)
// heavy     true = the step runs a check that waits in the machine-wide heavy-check queue (scripts/run-heavy.mjs, vitest's
//           globalSetup). Its deadline is timeoutMs PLUS the queue wait below, and EW_HEAVY_MAX_WAIT_MS bounds that wait, so
//           waiting for room never eats the step's own execution time. Exit 75 = the queue stayed busy; the check did not run.
// warnBefore  function({ cwd }) -> string[]: advisories gathered just before a FULL-mode step starts; each lands in the
//             report's `warnings` (and the console) and never fails the run
// warnBeforePartial  function({ cwd, selected }) -> string[]: like warnBefore, but consulted ONLY in a PARTIAL (--only) run, after the
//             step's env function ran; `selected` is the run's step list. Asked once per run per function, however many steps share it
// warnFile    a file (repo-relative) the step's command writes; removed before the step, then read after it
// quickWritesWarnFile  true when quickCmd also writes warnFile (the unit step's quick script passes the same reporter), so quick mode reads it too
// warnFrom    function(fileText) -> string[]: turns warnFile's contents into warnings (same treatment as warnBefore)
// skipIf      function({ cwd, env, git, mode, defaultBranch }) -> null | { run: true, reason } | { run: false, reason, log? }:
//             consulted ONLY in a FULL run (never quick, never --only), after the env checks. null = run the step. `{ run: true,
//             reason }` also runs it, but says why: the console line reads `(runs: <reason>)` and the row records
//             `skipCheck: <reason>`. `{ run: false, reason }` skips it: the row becomes status 'skipped' + skipKind 'local' +
//             `skipReason` (the final gate accepts it only if the step is in verify.skippable_steps), `log` (default: the reason) is written to
//             .verify/logs/<step>.log and `reason` is shown on the console. `git` is the report's git block (head, mergeBase, ...).
//             It must fail closed: anything but a positive answer runs the step, and a skipIf that throws or returns junk (an
//             async one included) does NOT skip (the step runs, a warning is recorded and the row's `skipCheck` reads
//             `skip check failed: <message>`). A step with no skipIf, or one that answered null, has no `skipCheck` key.

// The static guards CI runs (every `run: node scripts/check-*.mjs` line of .github/workflows/static-guards.yml, plus the
// vendored `run: node scripts/pipeline/workflow-contexts.mjs` guard, in that order). Hard-coded on purpose and pinned by scripts/__tests__/verify-steps.test.ts, which fails when CI gains a guard
// that verify does not run (verify must be a superset of what CI checks).
export const GUARD_SCRIPTS = [
  'scripts/check-timezone-hydration.mjs',
  'scripts/check-naive-day-bounds.mjs',
  'scripts/check-date-math.mjs',
  'scripts/check-clock-render.mjs',
  'scripts/check-utc-today.mjs',
  'scripts/check-request-now.mjs',
  'scripts/check-log-args.mjs',
  'scripts/check-csv-injection.mjs',
  'scripts/check-cron-registry.mjs',
  'scripts/check-migration-versions.mjs',
  'scripts/check-migration-replay-guard.mjs',
  'scripts/check-serialization-raise.mjs',
  'scripts/check-array-literal-append.mjs',
  'scripts/check-view-invoker.mjs',
  'scripts/check-definer-function-grants.mjs',
  'scripts/check-new-table-grants.mjs',
  'scripts/check-plan-cache-pins.mjs',
  'scripts/check-trigger-rls-writes.mjs',
  'scripts/check-wide-scope-filters.mjs',
  'scripts/check-static-channels.mjs',
  'scripts/check-shell-tap-targets.mjs',
  'scripts/check-claude-md.mjs',
  'scripts/check-claude-md-size.mjs',
  'scripts/check-employee-cohort-filter.mjs',
  'scripts/check-employee-column-reads.mjs',
  'scripts/check-stats-keys.mjs',
  'scripts/check-stats-viewer-projection.mjs',
  'scripts/check-stats-presentation.mjs',
  'scripts/check-shallow-url-params.mjs',
  'scripts/check-storage-access.mjs',
  'scripts/check-legacy-paths.mjs',
  'scripts/check-committed-pii.mjs',
  'scripts/check-guide-sites.mjs',
  'scripts/check-expected-checks.mjs',
  'scripts/check-rls-admin-tier.mjs',
  'scripts/check-rls-active-gate.mjs',
  'scripts/check-runner-policy.mjs',
  'scripts/check-media-readers.mjs',
  'scripts/pipeline/workflow-contexts.mjs',
];
const GUARDS_CMD = GUARD_SCRIPTS.map((g) => `node ${g}`).join(' && ');

// The npm-ci-dependent guards CI runs in the "Typecheck + Unit tests" job (every `run: npm run lint:*` line of
// .github/workflows/checks.yml except lint:hooks, which is the eslint pass below), in that order. They parse the
// TypeScript AST or keep shrink-only baselines (scripts/raw-error-text-baseline.json, raw-db-error-baseline.json, ewds-drift-baseline.json, safe-refresh-baseline.json, signed-out-catch-baseline.json), so a
// fixed file left in a baseline, or a new violation, used to fail only on CI. Hard-coded and pinned by
// scripts/__tests__/verify-steps.test.ts, which fails when checks.yml gains one that verify does not run. They add ~5s,
// so they run in quick mode too.
export const CI_NPM_GUARDS = [
  'lint:datetime-join',
  'lint:native-confirm',
  'lint:bare-act',
  'lint:raw-error-text',
  'lint:raw-db-error',
  'lint:ewds',
  'lint:safe-refresh',
  'lint:use-server-exports',
  'lint:e2e-fixture',
  'lint:authz',
  'lint:private-columns',
  'lint:push-revalidate',
  'lint:page-cover-keys',
  'lint:signed-out-catch',
  'lint:status-write-sites',
];
const NPM_GUARDS_CMD = CI_NPM_GUARDS.map((g) => `npm run ${g}`).join(' && ');
const QUICK_LINT_CMD = `${GUARDS_CMD} && ${NPM_GUARDS_CMD}`;

// The type-check is TS 7 (native) by default, chosen in scripts/lib/typecheck-compiler.mjs; the TS 5.9 rollback needs ~3-4.5GB
// of heap and CI sets the same limit (checks.yml), so this stays for it (kept on purpose: tests/verify-steps.test.ts pins it). Every
// tsc / eslint / next build here goes through scripts/run-heavy.mjs (the machine-wide heavy-check queue; CI and Vercel skip it).
const TSC_ENV = { NODE_OPTIONS: '--max-old-space-size=6144' };
// Written by scripts/verify-vitest-flaky-reporter.mjs (its default path); read back by the unit step's warnFrom.
const RETRIED_FILE = '.verify/vitest-retried.json';
// Telemetry stays off in the build and the smoke server: no Sentry DSN, no source-map upload.
const NO_TELEMETRY = { NEXT_PUBLIC_SENTRY_DSN: '', SENTRY_DSN: '', SENTRY_AUTH_TOKEN: '', SENTRY_ORG: '', SENTRY_PROJECT: '' };

const DB_CONTAINER = `supabase_db_${PROJECT}-pipeline`;
const GRANTS_CMD = `node scripts/check-relation-grants.mjs --docker=${DB_CONTAINER}`;
const CATALOG_CHECKER_CMD = `node scripts/check-catalog-checker-role.mjs --docker=${DB_CONTAINER}`;
const PLACEHOLDER_CMD = `node scripts/check-placeholder-history.mjs --docker=${DB_CONTAINER}`;
const ORPHAN_PHOTO_CMD = `node scripts/check-orphan-photo-refs.mjs --docker=${DB_CONTAINER}`;
const POLICY_SNAPSHOT_CMD = `node scripts/snapshot-policies.mjs --check --docker=${DB_CONTAINER}`;
const ADMIN_TIER_CMD = `node scripts/audit-rls-admin-tier.mjs --docker=${DB_CONTAINER}`;
// #1650: the policies + helper body behind ai_grammar_viewer_reads_all, the same catalog check CI's "Replay from zero" runs.
const AI_GRAMMAR_READ_ALL_CMD = `node scripts/check-ai-grammar-read-all.mjs --docker=${DB_CONTAINER}`;
// Probes every literal PostgREST select in app/ and lib/ against the replayed stack's API (embed-probe.yml's job). Unlike
// the checks above it talks HTTP, not docker, so its step gets the stack URL and service key from dbGrantsEnv().
const EMBED_PROBE_CMD = 'node scripts/check-postgrest-embeds.mjs';

export const STEPS = [
  { name: 'install', cmd: 'npm ci', quick: false },
  {
    name: 'typecheck',
    cmd: 'node scripts/run-heavy.mjs --typecheck',
    quick: true,
    quickCmd: 'node scripts/run-heavy.mjs --typecheck --quick',
    heavy: true,
    env: TSC_ENV,
  },
  // Full: every static guard CI runs (static-guards.yml), the npm-ci-dependent guards (checks.yml) + the react-hooks ESLint pass
  // (checks.yml). Quick: the guards + the react-hooks ESLint pass on the changed app files only (scripts/verify-quick-hooks-lint.mjs:
  // changed since the merge-base with origin/main, under app/ components/ hooks/ lib/; none = skip; an unknown merge-base fails).
  { name: 'lint', cmd: `${QUICK_LINT_CMD} && npm run lint:hooks`, quick: true, quickCmd: `${QUICK_LINT_CMD} && node scripts/verify-quick-hooks-lint.mjs`, heavy: true },
  // Full: the whole Vitest suite. `--retry=2` because this machine runs many sessions at once (load average 40-60 on 14 cores) and a
  // handful of timing-sensitive tests (5s timeouts, a scan-speed ceiling, an uncaught-exception race) flake under that load; a
  // genuinely broken test fails all three attempts, so a real regression still reds. Quick: the tests related to source files changed since the merge-base with origin/main, plus every test that scans the whole repo
  // (never "related" to a change; scripts/lib/quick-unit-scan-tests.mjs), run whenever ANY file changed (SQL-only and deletion-only too); nothing changed = skip; an unknown merge-base fails (never skips).
  // The retry is kept but not silent: scripts/verify-vitest-flaky-reporter.mjs writes every test that needed one to
  // RETRIED_FILE and each becomes a warning in the verify report, to be filed as a follow-up (Vitest's own JSON reporter
  // drops the retry count, hence the custom reporter).
  {
    name: 'unit',
    cmd: 'npx vitest run --retry=2 --reporter=default --reporter=./scripts/verify-vitest-flaky-reporter.mjs',
    quick: true,
    quickCmd: 'node scripts/verify-quick-unit.mjs',
    heavy: true,
    warnFile: RETRIED_FILE,
    quickWritesWarnFile: true, // scripts/verify-quick-unit.mjs passes the reporter too (and writes an empty list when it skips)
    warnFrom: retriedTestWarnings,
  },
  // Throwaway docker Postgres containers; leaves no state behind. Skipped in a full run when nothing it reads changed, or when the
  // local result cache holds every spec (scripts/lib/sql-arms-step.mjs). Calls the runner directly, not through npm: package.json is
  // deliberately not one of its inputs.
  SQL_ARMS_STEP,
  // Dedicated Supabase (project id eaglewatch-pipeline, shifted ports): db reset + pgTAP (supabase/tests).
  // warnBefore: the local Supabase CLI is not the version CI pins, which can change what `db reset` does.
  { name: 'db', cmd: `node scripts/pipeline/supabase-local.mjs reset-and-test --project ${PROJECT}`, quick: false, lockGroup: 'db', warnBefore: supabaseCliPinWarnings },
  // The post-reset database-check bundle: every catalog-state check CI's replay job runs after its replay
  // (migration-replay.yml), on the dedicated stack's db container and in CI's order: relation-grant invariant, the weekly
  // checks' login (catalog_checker), DMC
  // placeholder-history inventory, orphan-photo reference inventory, policy snapshot, admin-tier ratchet + helper contract,
// then the PostgREST embed probe (a select that resolves on prod but not on the replayed schema, #1553).
  // It keeps the historical name `db-grants` so pipeline.yml's expected_steps stays stable, hence no step per check. Each
  // check self-tests first (the login check's controls are SQL arms instead), and all run under the db lock.
  { name: 'db-grants', cmd: [GRANTS_CMD, CATALOG_CHECKER_CMD, PLACEHOLDER_CMD, ORPHAN_PHOTO_CMD, POLICY_SNAPSHOT_CMD, AI_GRAMMAR_READ_ALL_CMD, ADMIN_TIER_CMD, EMBED_PROBE_CMD].join(' && '), quick: false, lockGroup: 'db', env: () => dbGrantsEnv(), warnBeforePartial: stackFreshnessPartialWarnings },
  { name: 'build', cmd: 'npm run build', quick: false, lockGroup: 'db', heavy: true, env: () => ({ ...NO_TELEMETRY, ...supabaseEnv() }), warnBeforePartial: stackFreshnessPartialWarnings },
  // Seeds synthetic fixtures into the DEDICATED instance (scripts/verify-e2e-seed.mjs refuses any other URL), then smokes.
  {
    name: 'e2e',
    cmd: `node scripts/verify-e2e-seed.mjs --project ${PROJECT} && npx playwright test -c e2e/smoke/playwright.smoke.config.ts --project=smoke`,
    quick: false,
    lockGroup: 'db',
    env: () => ({ ...NO_TELEMETRY, ...e2eFixtureEnv(), ...supabaseEnv() }),
    warnBeforePartial: stackFreshnessPartialWarnings,
  },
];

// The dedicated local Supabase's URLs and keys as environment variables (KEY=value lines from supabase-local.mjs).
function supabaseEnv() {
  const r = runShell(`node scripts/pipeline/supabase-local.mjs env --project ${PROJECT}`, { cwd: ROOT });
  if (r.code !== 0) throw new Error(`could not read the local Supabase environment: ${(r.stderr || r.stdout).trim()}`);
  return Object.fromEntries(r.stdout.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

// Only the two variables the embed probe reads: the other checks in the bundle use --docker and must not pick up a DATABASE_URL.
function dbGrantsEnv() {
  const all = supabaseEnv();
  return { SUPABASE_URL: all.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: all.SUPABASE_SERVICE_ROLE_KEY };
}

// e2e/fixtures/test-env.sh is the single source of truth for the synthetic E2E users, fixed fixture ids and CRON_SECRET.
// Its Supabase URL/keys point at the developer's SHARED stack (port 55321), so they are NEVER taken from it: supabaseEnv()
// overrides every one of them with the dedicated instance (and verify-e2e-seed.mjs re-checks the URL before seeding).
function e2eFixtureEnv() {
  const text = readFileSync(join(ROOT, 'e2e', 'fixtures', 'test-env.sh'), 'utf8');
  const env = {};
  for (const m of text.matchAll(/^export\s+([A-Z][A-Z0-9_]*)="([^"]*)"/gm)) {
    if (/^(NEXT_PUBLIC_)?SUPABASE_/.test(m[1])) continue;
    env[m[1]] = m[2];
  }
  if (!env.E2E_TEST_PASSWORD || !env.E2E_TEST_ADMIN_EMAIL) throw new Error('e2e/fixtures/test-env.sh: no E2E_TEST_PASSWORD / E2E_TEST_ADMIN_EMAIL found');
  return env;
}

// ---- warnings (advisories that never fail a run) ----------------------------------------------------------------------

// The `version:` of the first supabase/setup-cli step in a workflow file, or null when it cannot be read. CI pins the CLI
// there (e2e.yml explains why: a later release broke replay-from-zero); a `# version: x` comment never matches.
export function parseCiSupabasePin(workflowText) {
  const lines = String(workflowText).split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*(?:-\s+)?uses:\s*supabase\/setup-cli\b/.test(l));
  if (at === -1) return null;
  const indent = (l) => /^\s*/.exec(l)[0].length;
  // `- uses:` opens the step itself, so its keys sit two columns further in than the dash; `uses:` as a later key is already at key level.
  const stepIndent = indent(lines[at]) + (/^\s*-\s/.test(lines[at]) ? 2 : 0);
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '' || l.trim().startsWith('#')) continue;
    if (indent(l) < stepIndent) break; // the next `- name:` / `- uses:` item: the step is over
    const m = /^\s+version:\s*['"]?([^\s'"#]+)/.exec(l);
    if (m) return m[1];
  }
  return null;
}

// The version `supabase --version` prints (a bare "2.118.0" line); null when the output has no such line. An upgrade notice
// ("... available: v2.120.0 (currently installed v2.118.0)") also contains versions, so only a line that is nothing but a
// version counts.
export function parseSupabaseCliVersion(output) {
  for (const line of String(output).split(/\r?\n/)) {
    const m = /^\s*(?:supabase\s+)?v?(\d+\.\d+\.\d+)\s*$/i.exec(line);
    if (m) return m[1];
  }
  return null;
}

// Warnings for a CI pin vs the local CLI version (either may be null = unreadable). Exact pin "2.105.0" must equal the local
// version; a floating pin "2.105.x" / "2.x" must match its prefix; anything else ("latest", "^2") cannot be compared.
export function compareSupabaseCli(ciPin, local) {
  const warnings = [];
  if (ciPin === null || ciPin === undefined) warnings.push('could not find the CI supabase CLI pin (no `version:` under the supabase/setup-cli step of .github/workflows/e2e.yml): cannot compare it with the local CLI');
  if (local === null || local === undefined) warnings.push('could not read the local supabase CLI version from `supabase --version`: cannot compare it with the CI pin');
  if (warnings.length > 0) return warnings;
  const pin = String(ciPin).replace(/^v/, '');
  const wild = /^(\d+(?:\.\d+)*)\.x$/i.exec(pin);
  let same;
  if (/^\d+\.\d+\.\d+$/.test(pin)) same = pin === local;
  else if (wild) same = local === wild[1] || local.startsWith(`${wild[1]}.`);
  else return [`the CI supabase CLI pin "${ciPin}" is not a version number, so it cannot be compared with the local supabase CLI ${local}`];
  return same ? [] : [`local supabase CLI ${local} differs from CI pin ${pin}: local db results may differ from CI`];
}

// The `db` step's warnBefore: read the pin out of e2e.yml, ask the local CLI, compare. `run` is injectable for tests.
export function supabaseCliPinWarnings({ cwd = ROOT, run = runShell } = {}) {
  let pin = null;
  try {
    pin = parseCiSupabasePin(readFileSync(join(cwd, '.github', 'workflows', 'e2e.yml'), 'utf8'));
  } catch { /* unreadable: compareSupabaseCli says so */ }
  const r = run('supabase --version', { cwd });
  return compareSupabaseCli(pin, r.code === 0 ? parseSupabaseCliVersion(r.stdout) : null);
}

// The warnBeforePartial of every step that needs the dedicated stack: a --only run that leaves out `db` skips the reset, so the
// stack may hold another checkout's schema. By now the step's env function has synced this checkout's supabase/ into
// .verify/supabase-workdir and started the instance; compare that workdir's ledger with it (scripts/lib/pipeline-stack-freshness.mjs).
export function stackFreshnessPartialWarnings({ cwd = ROOT, selected = /** @type {any[]} */ ([]), run = /** @type {any} */ (undefined) } = {}) {
  if (!shouldCheckStackFreshness({ mode: 'partial', selected })) return [];
  return stackFreshnessWarnings({ cwd, project: `${PROJECT}-pipeline`, selected, ...(run ? { run } : {}) });
}

// The unit step's warnFrom: one warning per test the reporter recorded as retried (see verify-vitest-flaky-reporter.mjs).
export function retriedTestWarnings(fileText) {
  let data;
  try { data = JSON.parse(fileText); } catch (e) { return [`could not read the retried-tests report (${e.message})`]; }
  if (!data || !Array.isArray(data.retried)) return ['the retried-tests report has no `retried` list'];
  return data.retried.map((t) => `flaky: "${t.name}" (${t.file}) ${t.state === 'passed' ? `needed ${t.retryCount} ${t.retryCount === 1 ? 'retry' : 'retries'} to pass` : `failed all ${t.retryCount + 1} attempts`}`);
}
// ---- end of the project-specific part ---------------------------------------------------------------------------------

export const DB_URL_VARS = [
  'NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_URL', 'DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_URL_NON_POOLING', 'POSTGRES_PRISMA_URL',
  'DIRECT_URL', 'SUPABASE_DB_URL', 'PGHOST', 'PGHOSTADDR',
];
const HOST_ONLY_VARS = new Set(['PGHOST', 'PGHOSTADDR']); // bare host names (libpq environment variables), not URLs
// The files a framework (Next.js, dotenv-flow, ...) loads from the repo root. verify scans them as well as the process
// environment: a remote URL there reaches the db steps even when the shell never exported it.
export const ENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local', '.env.test', '.env.test.local'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const STEP_TIMEOUT_MS = 30 * 60_000;
// How long a `heavy` step may wait in the heavy-check queue before giving up with exit 75 (scripts/lib/heavy-slots.mjs).
// No mode has an outer clock (the Stop hook that ran quick mode under one, stop-verify, is retired and un-vendored):
// each step has its own 30 minutes, which the wait extends, so waiting for room never eats the time the checks need.
export { QUEUE_WAIT_QUICK_MS, QUEUE_WAIT_FULL_MS };
const QUEUE_BUSY_EXIT = 75;
const EXCERPT_LINES = 40;
const NAME_RE = /^[A-Za-z0-9._-]+$/;

class UsageError extends Error {}
class Refused extends Error {}

// The `kind` of a skipIf `{ run: true, reason, kind }` answer that means GitHub's CI will run this step too, so deferring it to a CI
// proof is sound (scripts/lib/sql-arms-step.mjs: a sql-arms dependency changed, and what the cache plan then made of it). Any other
// kind, or none, means CI would not run the step (forced run, CI env, no merge-base, default branch, git error ...): a --defer for it is refused.
const DEFER_TO_CI_KINDS = new Set(['deps-changed', 'planned', 'plan-failed']);

const human = (ms) => (ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`);
const slug = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';

// Last N lines of a log, readable in a terminal-less place: colours gone, and a progress bar that redraws itself with
// carriage returns shows only its final state.
export function excerpt(text, n = EXCERPT_LINES) {
  const clean = String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .split('\n')
    .map((l) => l.replace(/\r+$/, '').split('\r').pop());
  while (clean.length > 0 && clean[clean.length - 1].trim() === '') clean.pop();
  return clean.slice(-n).join('\n');
}

// libpq lets a connection string carry `host=` / `hostaddr=` (query parameters, or key=value pairs) that OVERRIDE the host
// in the URL, and a comma-separated list of hosts; a value starting with "/" is a unix-socket directory (local).
const splitHosts = (v) => String(v).split(',').map((h) => h.trim()).filter(Boolean).map((h) => (h.startsWith('/') ? 'localhost' : h.toLowerCase()));

// Every host a guarded value can connect to, or null when it cannot be read (cannot prove it is local).
function hostsOf(name, raw) {
  const value = String(raw).trim();
  if (HOST_ONLY_VARS.has(name)) return splitHosts(value);
  if (value.includes('://')) {
    let url;
    try { url = new URL(value); } catch { return null; }
    const hosts = splitHosts(url.hostname);
    for (const key of ['host', 'hostaddr']) {
      const v = url.searchParams.get(key);
      if (v) hosts.push(...splitHosts(v));
    }
    return hosts;
  }
  if (value.includes('=')) { // key=value connection string
    const hosts = [];
    for (const m of value.matchAll(/(?:^|\s)(?:host|hostaddr)\s*=\s*('(?:[^'\\]|\\.)*'|\S+)/g)) hosts.push(...splitHosts(m[1].replace(/^'|'$/g, '')));
    return hosts;
  }
  return null;
}

// Which of the guarded variables point somewhere other than this machine. Reports names and hosts only: a DATABASE_URL
// carries a password and must never be echoed.
export function nonLocalDb(env) {
  const bad = [];
  for (const name of DB_URL_VARS) {
    const raw = env?.[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const hosts = hostsOf(name, raw);
    if (hosts === null) bad.push({ name, host: 'unparseable value' });
    else {
      const remote = hosts.find((h) => !LOCAL_HOSTS.has(h));
      if (remote !== undefined) bad.push({ name, host: remote });
    }
  }
  return bad;
}

// dotenv 16.x lib/main.js `LINE` (the copy bundled in @next/env 16.4.3 is identical): the grammar the loaders use, so a name is
// recognised exactly when they would load it. Names are [\w.-]+, the separator is `=` or `: `, and a quoted value (with \" style
// escapes) may span lines. Copied rather than imported: dotenv is only a transitive dependency. Shared with
// scripts/worktree-env-local.mjs.
export const DOTENV_LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm

// The guarded variables the repo's .env files define: [{ file, name, value }]. Each file is parsed the way dotenv 16.x's parse()
// does (what Next.js loads at runtime): `NAME=value` and `NAME: value`, `[\w.-]` names, quoted values (also across lines), a
// trailing `#` comment, \r\n line ends. A missing file is normal; any other read error propagates (verify then stops with
// exit 2) rather than letting an unreadable file pass as clean.
export function readEnvFiles(root) {
  const defs = [];
  for (const file of ENV_FILES) {
    let text;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') continue;
      throw e;
    }
    for (const m of text.replace(/\r\n?/g, '\n').matchAll(DOTENV_LINE)) {
      if (!DB_URL_VARS.includes(m[1])) continue;
      let value = (m[2] || '').trim();
      const quote = /^(['"`])([\s\S]*)\1$/m.exec(value);
      value = quote ? quote[2] : value;
      if (quote?.[1] === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
      defs.push({ file, name: m[1], value });
    }
  }
  return defs;
}

// Non-local values in the .env files, except for variables the process environment (or the step's env) sets itself:
// those win over a file (dotenv never overrides an existing variable), and are checked on their own.
export function nonLocalEnvFiles(defs, shadow) {
  const bad = [];
  for (const d of defs) {
    const set = shadow?.[d.name];
    if (set !== undefined && set !== null && String(set).trim() !== '') continue;
    const [hit] = nonLocalDb({ [d.name]: d.value });
    if (hit) bad.push({ ...hit, file: d.file });
  }
  return bad;
}

const refusal = (bad, where) => `refusing to run: ${bad.map((b) => `${b.name} points at non-local host "${b.host}" (in ${b.file ?? where})`).join('; ')}. verify resets the database; use the dedicated local Supabase${bad.some((b) => b.file) ? ' (remove the value from the .env file, or set it to the local one in the environment)' : ''}.`;

function validateSteps(steps) {
  const seen = new Set();
  if (!Array.isArray(steps) || steps.length === 0) throw new UsageError('STEPS must be a non-empty array');
  for (const s of steps) {
    if (!s || typeof s.name !== 'string' || !NAME_RE.test(s.name)) throw new UsageError(`bad step name: ${JSON.stringify(s?.name)} (use letters, digits, ".", "_", "-")`);
    if (seen.has(s.name)) throw new UsageError(`duplicate step name: ${s.name}`);
    seen.add(s.name);
    if (typeof s.cmd !== 'string' || !s.cmd.trim()) throw new UsageError(`step ${s.name}: cmd must be a non-empty string`);
    if (s.quickCmd !== undefined && (typeof s.quickCmd !== 'string' || !s.quickCmd.trim())) throw new UsageError(`step ${s.name}: quickCmd must be a non-empty string`);
    if (s.heavy !== undefined && typeof s.heavy !== 'boolean') throw new UsageError(`step ${s.name}: heavy must be a boolean`);
    if (s.lockGroup !== undefined && (typeof s.lockGroup !== 'string' || !NAME_RE.test(s.lockGroup))) throw new UsageError(`step ${s.name}: bad lockGroup`);
    if (s.warnBefore !== undefined && typeof s.warnBefore !== 'function') throw new UsageError(`step ${s.name}: warnBefore must be a function`);
    if (s.warnBeforePartial !== undefined && typeof s.warnBeforePartial !== 'function') throw new UsageError(`step ${s.name}: warnBeforePartial must be a function`);
    if ((s.warnFile === undefined) !== (s.warnFrom === undefined)) throw new UsageError(`step ${s.name}: warnFile and warnFrom go together`);
    if (s.quickWritesWarnFile !== undefined && (typeof s.quickWritesWarnFile !== 'boolean' || s.warnFile === undefined)) throw new UsageError(`step ${s.name}: quickWritesWarnFile must be a boolean and needs warnFile`);
    if (s.skipIf !== undefined && typeof s.skipIf !== 'function') throw new UsageError(`step ${s.name}: skipIf must be a function`);
    if (s.runCmd !== undefined && typeof s.runCmd !== 'function') throw new UsageError(`step ${s.name}: runCmd must be a function`);
    if (s.warnFile !== undefined && (typeof s.warnFile !== 'string' || !s.warnFile.trim() || typeof s.warnFrom !== 'function')) throw new UsageError(`step ${s.name}: warnFile must be a path and warnFrom a function`);
  }
}

// Consecutive steps sharing a lockGroup become one segment (one lock acquisition); everything else is its own segment.
function segmentsOf(steps) {
  const out = [];
  for (const s of steps) {
    const last = out[out.length - 1];
    if (s.lockGroup && last && last.group === s.lockGroup) last.steps.push(s);
    else out.push({ group: s.lockGroup ?? null, steps: [s] });
  }
  return out;
}

function gitInfo(root, defaultBranch) {
  const o = { cwd: root };
  const safe = (fn) => { try { return fn(); } catch { return null; } };
  const head = safe(() => headSha(o));
  const baseRef = `origin/${defaultBranch}`;
  const base = safe(() => revParse(baseRef, o));
  return {
    head,
    base,
    mergeBase: base ? safe(() => mergeBase('HEAD', baseRef, o)) : null,
    dirty: head === null ? null : safe(() => !isClean(o)),
    tree: safe(() => treeFingerprint(o)), // fixed at the START: the report is bound to the tree that was verified
  };
}

function writeReport(file, report) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`);
  renameSync(tmp, file);
}

/**
 * Runs verify. Returns { exitCode, report } (report is null when nothing ran: usage error or --list).
 * opts: argv, cwd (repo root; default = the directory above scripts/), env (default process.env), steps (default STEPS),
 *       lockDir (default: the machine-wide lock directory), lockWaitMs (default: 30 min), historyFile (default: see historyPath), out (stdout-like), err (stderr-like).
 */
export async function runVerify(opts = {}) {
  const { argv = [], cwd = ROOT, env = process.env, steps = STEPS, lockDir, lockWaitMs, historyFile, out = process.stdout, err = process.stderr } = opts;
  const say = (s) => out.write(`${s}\n`);
  const warn = (s) => err.write(`${s}\n`);

  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { quick: { type: 'boolean' }, only: { type: 'string' }, defer: { type: 'string', multiple: true }, list: { type: 'boolean' } }, allowPositionals: false, strict: true }));
    validateSteps(steps);
    if (values.only !== undefined) {
      const known = new Set(steps.map((s) => s.name));
      const unknown = values.only.split(',').map((s) => s.trim()).filter((s) => s && !known.has(s));
      if (unknown.length > 0 || values.only.trim() === '') throw new UsageError(`unknown step(s): ${unknown.join(', ') || '(none given)'}. Steps: ${[...known].join(', ')}`);
    }
    if (values.defer !== undefined) {
      const known = new Set(steps.map((s) => s.name));
      const named = values.defer.flatMap((v) => v.split(',')).map((x) => x.trim());
      const unknown = named.filter((x) => x && !known.has(x));
      if (named.length === 0 || named.some((x) => !x) || unknown.length > 0) throw new UsageError(`--defer: unknown or empty step name(s): ${unknown.join(', ') || '(none given)'}. Steps: ${[...known].join(', ')}`);
      // A deferred step is only meaningful in a full run: --quick / --only reports are never accepted by final-gate anyway.
      if (values.quick || values.only !== undefined) throw new UsageError('--defer applies to a full run only (not with --quick or --only)');
    }
  } catch (e) {
    warn(`verify: ${e.message}`);
    return { exitCode: 2, report: null };
  }

  if (values.list) {
    for (const s of steps) say(`${s.name.padEnd(14)} ${s.quick ? 'quick' : '     '} ${(s.lockGroup ? `lock:${s.lockGroup}` : '').padEnd(10)} ${s.cmd}${s.quickCmd ? `  (quick: ${s.quickCmd})` : ''}`);
    return { exitCode: 0, report: null };
  }

  const only = values.only === undefined ? null : new Set(values.only.split(',').map((s) => s.trim()).filter(Boolean));
  const mode = only ? 'partial' : values.quick ? 'quick' : 'full';
  const selected = steps.filter((s) => (only ? only.has(s.name) : values.quick ? s.quick === true : true));
  if (selected.length === 0) {
    warn(`verify: no steps selected for mode ${mode}`);
    return { exitCode: 2, report: null };
  }
  const deferNames = values.defer === undefined ? [] : [...new Set(values.defer.flatMap((v) => v.split(',')).map((x) => x.trim()))];
  const commandOf = (s) => (values.quick && s.quickCmd ? s.quickCmd : s.cmd);

  const loaded = await loadConfig(cwd);
  if (!loaded.ok) warn(`verify: ignoring unusable .claude/pipeline.yml (${loaded.errors.join('; ')}); using defaults`);
  const config = loaded.ok ? loaded.config : null;
  // --defer: each step must be one the repo's own config lets CI vouch for (verify.deferrable_steps) and say where (verify.ci_proof).
  // The reason names that workflow and job; final-gate reads the authoritative copy from the base branch.
  const deferred = new Map();
  for (const name of deferNames) {
    const spec = config?.verify?.deferrable_steps?.includes(name) ? config.verify.ci_proof?.[name] : undefined;
    if (!spec) {
      warn(`verify: --defer ${name}: not allowed: list it in verify.deferrable_steps with a verify.ci_proof entry in .claude/pipeline.yml`);
      return { exitCode: 2, report: null };
    }
    deferred.set(name, `deferred to CI (${spec.workflow}#${spec.job})`);
  }
  const reportFile = resolve(cwd, config?.verify?.report ?? '.verify/report.json');
  const logsDir = join(cwd, '.verify', 'logs');
  const lockName = (group) => `${group}-${slug(config?.project ?? basename(cwd))}`;

  const startedAt = new Date();
  const report = {
    version: 1,
    mode,
    ok: false,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    expectedSteps: selected.map((s) => s.name),
    git: gitInfo(cwd, config?.default_branch ?? 'main'),
    steps: selected.map((s) => ({ name: s.name, status: 'not-run', durationMs: 0, command: commandOf(s), exitCode: null, errorExcerpt: '' })),
    warnings: [], // [{ step, message }]: advisories that never fail a run (a CLI version drift, a test that needed a retry)
  };
  const row = (s) => report.steps[selected.indexOf(s)];
  const addWarnings = (step, messages) => {
    for (const message of messages) {
      report.warnings.push({ step, message });
      say(`[WARN] ${step}: ${message}`);
    }
  };
  // Warnings are advisory: a hook that throws is itself a warning, never a failed or refused run.
  const guarded = (step, fn) => {
    try { return fn(); } catch (e) { addWarnings(step, [`warning check failed: ${e.message}`]); return []; }
  };
  const askedPartial = new Set(); // warnBeforePartial functions already consulted this run
  const finish = (exitCode, error) => {
    report.finishedAt = new Date().toISOString();
    report.ok = exitCode === 0;
    if (error) report.error = error;
    writeReport(reportFile, report);
    try {
      const file = historyPath(env, historyFile);
      if (file) appendHistory(file, buildHistoryLine(report, { project: config?.project ?? basename(cwd), dir: resolve(cwd), exitCode }), { lockDir });
    } catch (e) {
      warn(`verify: run history not written: ${e.message}`);
    }
    return { exitCode, report };
  };

  try {
    const bad = nonLocalDb(env);
    if (bad.length > 0) {
      warn(`verify: ${refusal(bad, 'the environment')}`);
      return finish(2, refusal(bad, 'the environment'));
    }
    const fileDefs = readEnvFiles(cwd);
    for (const s of selected) {
      if (typeof s.env === 'function') continue; // resolved (and checked) when the step starts
      const badStep = [...nonLocalDb(s.env ?? {}), ...nonLocalEnvFiles(fileDefs, { ...env, ...s.env })];
      if (badStep.length > 0) {
        warn(`verify: ${refusal(badStep, `step ${s.name}'s env`)}`);
        return finish(2, refusal(badStep, `step ${s.name}'s env`));
      }
    }
    // Also at the point of use (below): an env function can shadow a file value, so its steps are judged once it has run.

    mkdirSync(logsDir, { recursive: true });
    for (const s of selected) rmSync(join(logsDir, `${s.name}.log`), { force: true }); // a stale log must not pass for this run's

    // A deferred step is never run here (no env function, no runCmd, no db lock work), but its skipIf is still asked, once, BEFORE any
    // step runs: a step its own rule skips stays a local skip (the gate accepts that for a skippable step), one that must run for a
    // reason CI shares is deferred to CI, and one that must run for a reason CI would not act on is refused (exit 2) up front, so no
    // other step's time is wasted and the gate never waits for a CI run that will not start. A skipIf that throws or answers with
    // junk never skips: the step stays deferred to CI and the problem is a warning. runStep reuses the stored decision.
    const deferredDecision = new Map(); // step name -> { skip: { reason, log? } | null, runReason: string | null }
    for (const s of selected) {
      if (!deferred.has(s.name)) continue;
      let skip = null;
      let runReason = null;
      if (s.skipIf) {
        try {
          const d = s.skipIf({ cwd, env, git: report.git, mode, defaultBranch: config?.default_branch ?? 'main', deferred: true });
          if (d && typeof d.then === 'function') d.then(undefined, () => {}); // consume a later rejection: an async skipIf is an invalid answer
          if (d !== null && d !== undefined) {
            const reasoned = typeof d === 'object' && typeof d.reason === 'string' && d.reason.trim() !== '';
            const kindOk = d.kind === undefined || typeof d.kind === 'string';
            if (reasoned && kindOk && d.run === true) {
              runReason = d.reason.trim();
              if (!DEFER_TO_CI_KINDS.has(d.kind)) {
                throw new Refused(`cannot defer ${s.name}: ${runReason}${d.kind ? ` (${d.kind})` : ''}; run without --defer`);
              }
            } else if (reasoned && d.run === false && (d.log === undefined || typeof d.log === 'string')) skip = d;
            else throw new Error('skipIf must return null, { run: true, reason, kind? } or { run: false, reason, log? }');
          }
        } catch (e) {
          if (e instanceof Refused) throw e;
          addWarnings(s.name, [`skip check failed, so the step stays deferred to CI: ${e.message}`]);
          runReason = `skip check failed: ${e.message}`;
        }
      }
      deferredDecision.set(s.name, { skip, runReason });
    }

    // One step. Returns true to continue, false to stop (failure).
    async function runStep(s) {
      const r = row(s);
      if (deferred.has(s.name)) {
        const t1 = Date.now();
        const { skip, runReason } = deferredDecision.get(s.name);
        if (skip) {
          r.status = 'skipped';
          r.skipKind = 'local';
          r.skipReason = skip.reason.trim();
          writeFileSync(join(logsDir, `${s.name}.log`), skip.log ?? `skipped: ${r.skipReason}\n`);
        } else {
          r.status = 'skipped';
          r.skipKind = 'ci';
          r.skipReason = deferred.get(s.name);
          if (runReason !== null) r.skipCheck = runReason;
          writeFileSync(join(logsDir, `${s.name}.log`), `skipped: ${r.skipReason}\n`);
        }
        r.durationMs = Date.now() - t1;
        say(`[skip] ${s.name} (${r.skipReason})`);
        return true;
      }
      const stepEnv = typeof s.env === 'function' ? await s.env() : (s.env ?? {});
      const badNow = [...nonLocalDb({ ...env, ...stepEnv }), ...nonLocalEnvFiles(fileDefs, { ...env, ...stepEnv })];
      if (badNow.length > 0) throw new Refused(refusal(badNow, `step ${s.name}'s env`));
      // A skip is only ever consulted in a full run, after the refusal checks above. A skipIf that throws or answers with junk
      // never skips: the step runs and the problem is a warning.
      let skip = null;
      let runReason = null; // why a consulted skipIf let the step run (null = it said nothing, or was not consulted)
      if (mode === 'full' && s.skipIf) {
        try {
          const d = s.skipIf({ cwd, env, git: report.git, mode, defaultBranch: config?.default_branch ?? 'main' });
          // An async skipIf is an invalid answer; consume its eventual rejection so it cannot become an unhandledRejection.
          if (d && typeof d.then === 'function') d.then(undefined, () => {});
          if (d !== null && d !== undefined) {
            const reasoned = typeof d === 'object' && typeof d.reason === 'string' && d.reason.trim() !== '';
            if (reasoned && d.run === true) runReason = d.reason.trim();
            else if (reasoned && d.run === false && (d.log === undefined || typeof d.log === 'string')) skip = d;
            else throw new Error('skipIf must return null, { run: true, reason } or { run: false, reason, log? }');
          }
        } catch (e) {
          addWarnings(s.name, [`skip check failed, so the step runs: ${e.message}`]);
          runReason = `skip check failed: ${e.message}`;
        }
      }
      if (skip) {
        const t1 = Date.now();
        r.status = 'skipped';
        r.skipKind = 'local';
        r.skipReason = skip.reason.trim();
        writeFileSync(join(logsDir, `${s.name}.log`), skip.log ?? `skipped: ${r.skipReason}\n`);
        r.durationMs = Date.now() - t1;
        say(`[skip] ${s.name} (${r.skipReason})`);
        return true;
      }
      // A full run may swap in a different command (runCmd), e.g. sql-arms skipping frozen proofs. One that throws or answers with
      // junk leaves the plain `cmd` in place and is a warning; the console line and the report row show the command that ran.
      if (mode === 'full' && s.runCmd) {
        try {
          const c = s.runCmd({ cwd, env, git: report.git, mode, defaultBranch: config?.default_branch ?? 'main' });
          if (typeof c === 'string' && c.trim()) r.command = c;
          else if (c !== null && c !== undefined) throw new Error('runCmd must return a non-empty string');
        } catch (e) {
          addWarnings(s.name, [`runCmd failed, so the plain command runs: ${e.message}`]);
        }
      }
      if (mode === 'full' && s.warnBefore) addWarnings(s.name, guarded(s.name, () => s.warnBefore({ cwd })));
      if (mode === 'partial' && s.warnBeforePartial && !askedPartial.has(s.warnBeforePartial)) {
        askedPartial.add(s.warnBeforePartial);
        addWarnings(s.name, guarded(s.name, () => s.warnBeforePartial({ cwd, selected })));
      }
      const warnFile = s.warnFile && (r.command === s.cmd || s.quickWritesWarnFile === true) ? resolve(cwd, s.warnFile) : null; // not for a quickCmd that never writes it
      if (warnFile) rmSync(warnFile, { force: true }); // a stale file must not pass for this run's
      if (runReason !== null) r.skipCheck = runReason;
      say(`[run ] ${s.name}: ${r.command}${runReason !== null ? `  (runs: ${runReason})` : ''}`);
      const t0 = Date.now();
      // A heavy step may wait for room in the heavy-check queue; bound that wait and add it to the deadline, so the wait never
      // eats the step's execution time. A non-heavy step clears the bound explicitly: the child env is merged over
      // process.env (proc.mjs), so a verify running inside an outer verify's heavy step would otherwise inherit it.
      const queueWaitMs = s.heavy ? (mode === 'quick' ? QUEUE_WAIT_QUICK_MS : QUEUE_WAIT_FULL_MS) : 0;
      const runEnv = { ...stepEnv, EW_HEAVY_MAX_WAIT_MS: s.heavy ? String(queueWaitMs) : '' };
      const res = await runShellAsync(r.command, { cwd, env: env === process.env ? runEnv : { ...env, ...runEnv }, timeoutMs: (s.timeoutMs ?? STEP_TIMEOUT_MS) + queueWaitMs });
      r.durationMs = Date.now() - t0;
      r.exitCode = res.code;
      const output = `${res.stdout}${res.stderr ? `${res.stdout && !res.stdout.endsWith('\n') ? '\n' : ''}${res.stderr}` : ''}`;
      writeFileSync(join(logsDir, `${s.name}.log`), output);
      const passed = res.code === 0 && !res.timedOut;
      r.status = passed ? 'pass' : 'fail';
      if (!passed) {
        const queueBusy = s.heavy && res.code === QUEUE_BUSY_EXIT && !res.timedOut; // the check never ran
        r.errorExcerpt = excerpt(`${res.timedOut ? `[timed out after ${human((s.timeoutMs ?? STEP_TIMEOUT_MS) + queueWaitMs)}]\n` : ''}${queueBusy ? '[heavy-check queue busy: the check did not run, it did not fail]\n' : ''}${output}`);
        say(`[FAIL] ${s.name} (exit ${res.code}${res.timedOut ? ', timed out' : ''}${queueBusy ? ', queue busy' : ''}, ${(r.durationMs / 1000).toFixed(1)}s)`);
        say(r.errorExcerpt.split('\n').slice(-15).map((l) => `       ${l}`).join('\n'));
      } else {
        say(`[pass] ${s.name} (${(r.durationMs / 1000).toFixed(1)}s)`);
      }
      if (warnFile) {
        let text = null;
        try { text = readFileSync(warnFile, 'utf8'); } catch { /* missing: reported below */ }
        if (text !== null) addWarnings(s.name, guarded(s.name, () => s.warnFrom(text)));
        else if (passed) addWarnings(s.name, [`expected ${s.warnFile} was not written, so retries and the like went unreported`]);
      }
      return passed;
    }

    let stopped = false;
    for (const seg of segmentsOf(selected)) {
      if (!seg.group || seg.steps.every((x) => deferred.has(x.name))) { // no lock for a group whose steps are all deferred (none of them runs)
        for (const x of seg.steps) {
          stopped = !(await runStep(x));
          if (stopped) break;
        }
      } else {
        let lastNote = -Infinity;
        try {
          await withLock(lockName(seg.group), async () => {
            for (const s of seg.steps) {
              if (!(await runStep(s))) { stopped = true; return; }
            }
          }, {
            ...(lockDir ? { dir: lockDir } : {}),
            ...(lockWaitMs !== undefined ? { waitMs: lockWaitMs, pollMs: Math.min(100, lockWaitMs) } : {}),
            onWait: (owner, waitedMs) => {
              if (waitedMs - lastNote >= 30_000) {
                lastNote = waitedMs;
                warn(`verify: waiting for lock ${lockName(seg.group)} held by pid ${owner?.pid ?? '?'} on ${owner?.host ?? '?'}`);
              }
            },
          });
        } catch (e) {
          if (e?.name !== 'LockTimeoutError' && e?.name !== 'LockLostError') throw e;
          // Could not take the lock (timeout), or lost it while steps ran: the group's results cannot be trusted.
          const ran = seg.steps.filter((s) => row(s).status !== 'not-run');
          const target = ran.length > 0 ? row(ran[ran.length - 1]) : row(seg.steps[0]);
          target.status = 'fail';
          target.errorExcerpt = excerpt(`${e.message}\n${target.errorExcerpt}`);
          warn(`verify: ${e.message}`);
          stopped = true;
        }
      }
      if (stopped) break;
    }

    const ok = report.steps.every((s) => s.status === 'pass' || s.status === 'skipped');
    const failed = report.steps.find((s) => s.status === 'fail');
    if (report.warnings.length > 0) say(`verify: ${report.warnings.length} warning(s) - listed above and in the report's "warnings" (they do not fail the run)`);
    const skipped = report.steps.filter((s) => s.status === 'skipped').length;
    const passed = report.steps.filter((s) => s.status === 'pass').length;
    const tally = skipped > 0 ? `${passed} passed, ${skipped} skipped (${report.steps.length} steps)` : `${passed}/${report.steps.length} steps passed`;
    say(`verify (${mode}): ${ok ? 'PASS' : `FAIL at ${failed?.name ?? '?'}`} - ${tally}. Report: ${reportFile}`);
    return finish(ok ? 0 : 1);
  } catch (e) {
    warn(`verify: ${e.message}`);
    return finish(2, e instanceof Refused ? e.message : `internal error: ${e.message}`);
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMain()) {
  installSignalForwarding(); // steps run detached (own process group): forward SIGTERM/SIGINT/SIGHUP so none is orphaned
  runVerify({ argv: process.argv.slice(2) }).then((r) => { process.exitCode = r.exitCode; });
}
