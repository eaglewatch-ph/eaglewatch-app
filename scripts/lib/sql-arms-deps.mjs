// Can this change affect the `sql-arms` verify step? — the pure rule behind the skip in scripts/lib/sql-arms-step.mjs, plus the two
// small git helpers that feed it. `sql-arms` (scripts/verify-sql-arms.mjs --all) replays the migrations into throwaway
// Postgres containers and runs every SQL arm against them: 10-30 minutes, and a change that touches none of its inputs
// cannot change its answer. CI always runs it (and so does a local run when asked); this only spares the local full
// verify a half-hour proof of nothing.
//
// FAIL CLOSED. Every way this rule can fail to be sure answers "run the arms": not the full mode, CI set, a forced run,
// no merge-base, on main, a git error, an empty diff, or any path on the list below. Only a positive, complete answer
// skips. The dependency list is deliberately a list of INPUTS, not a clever derivation, so a new input has to be added
// here by hand — scripts/__tests__/sql-arms-deps-completeness.test.ts (written separately) proves the list by
// checking that every file the runner and its arms read is covered, so a forgotten input is a red test, not a skip.
//
// package.json is deliberately NOT a dependency. Both the local step and CI call `node scripts/verify-sql-arms.mjs --all`
// directly (not through npm), and the runner imports only node builtins and the libs listed below, so no npm package
// can change what it does.
//
// This file imports node builtins ONLY: a dependency on another repo file would widen its own dependency set.
//
// Only two glob shapes exist, matching scripts/lib/expected-checks.mjs: `dir/**` (a prefix) and a literal path.

import { spawnSync } from 'node:child_process'

export const SQL_ARMS_DEP_GLOBS = Object.freeze([
  // The schema under test: every migration is replayed.
  'supabase/migrations/**',

  // The arms themselves and the fixtures/specs they load.
  'scripts/sql-arms/**',
  'docs/audits/**',
  'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql',
  'scripts/lib/store-groups-sql-fixture.mjs',
  // The admin-tier RLS arms (#1460): the PR 1 restore runbook one arm executes, and the libs two arms import.
  'docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql',
  'scripts/lib/admin-tier-contract.mjs',
  'scripts/lib/admin-tier-matchers.mjs',
  'scripts/rls-admin-tier/dry-run-wrap.mjs',
  // Batch B1 (#1491): the differential harness, the generator libs and batch definitions the arms import, and the
  // prod catalog dump, baseline snapshot and restore runbook the B1 arm reads.
  'scripts/lib/rls-differential.mjs',
  'scripts/rls-admin-tier/**',
  'docs/rls/batches/**',
  'docs/runbooks/2026-10-13-rls-b1-restore.sql',
  // Batch B2: the restore runbook the B2 differential executes.
  'docs/runbooks/2026-10-29-rls-b2-restore.sql',
  // Batch B3a: the restore runbook the B3a differential executes.
  'docs/runbooks/2026-11-17-rls-b3a-restore.sql',
  // The stats import-days rollback (#1604): the hand-run script one arm executes.
  'docs/runbooks/2026-10-30-stats-import-days-rollback.sql',
  // The stats import-returns rollback (#1678): the hand-run script the 20261105120200 arm executes.
  'docs/runbooks/2026-11-05-stats-import-returns-rollback.sql',
  // The stats import-windows rollback (PR gamma, migration B): the hand-run script the 20261111100101 arm executes.
  'docs/runbooks/2026-11-11-stats-import-windows-rollback.sql',
  // The return-now-filed rollback (PR 4b): the hand-run script the 20261118120300 arm executes.
  'docs/runbooks/2026-11-18-return-now-filed-rollback.sql',
  // The loan follow-ups rollback (#1906 / #1908 / #1998): the hand-run script that restores the 20261118120300 / 20261122120000 / 20261118120100 bodies, reconciles
  // status_change_unfiled and drops the link column; replayed with the migrations it undoes, so a change to it changes what an arm over that pair would prove.
  'docs/runbooks/2026-11-25-loan-followups-rollback.sql',
  // The cron run-results history rollback (#2063): the hand-run script the 20261201120000 arm executes (it restores the 20261125120000 body and comment and drops cron_run_result_history; cron_run_results is left untouched).
  'docs/runbooks/2026-12-01-cron-run-results-history-rollback.sql',
  // The storage refs thumb-protection restore (PR #2194): the hand-run script the 20261211100000 arm executes.
  'docs/runbooks/2026-12-11-storage-refs-thumb-protection-restore.sql',
  // The storage claim hardening restore (#2197 / #1856 / #2253): the hand-run script the 20261215100000 arm executes.
  'docs/runbooks/2026-12-15-storage-claim-hardening-restore.sql',
  // The SA territory restore script (PR C): the 20261121110000 race arm slices its function and rehearses it.
  'docs/runbooks/2026-11-21-sa-territory-restore.sql',
  // The PR B store-link restore script (migration 20261219100100): the arm 20261219100100-mcdo-guiguinto-retag-states.mjs executes it.
  'docs/runbooks/2026-12-19-pr-b-store-links-restore.sql',
  // The SA store-links / Camarin duplicate restore script (migration 20261231100200): the arm 20261231100200-sa-store-links-camarin-dedupe-states.mjs executes it.
  'docs/runbooks/2026-12-31-sa-store-links-camarin-restore.sql',

  // The mcdo_clear_duplicate rollback order (#2433): the four hand-run runbooks the arm 20270114100100-mcdo-keep-tier1-rollback-order.mjs executes in the documented order.
  'docs/runbooks/2026-12-24-mcdo-clear-duplicate-keep-tier1-rollback.sql',
  'docs/runbooks/2026-12-24-mcdo-loose-duplicates-rollback.sql',
  'docs/runbooks/2027-01-08-mcdo-duplicate-rejections-rollback.sql',
  'docs/runbooks/2027-01-13-mcdo-loose-bulk-undo-rollback.sql',
  // The audit rollback's drop block lock (#3152): the arm 20270122110200-mcdo-import-commit-audit-rollback-race.mjs slices the block out of this runbook.
  'docs/runbooks/2027-01-22-mcdo-import-commit-audit-rollback.sql',

  // The runner and the libs it imports.
  'scripts/verify-sql-arms.mjs',
  'scripts/lib/sql-arms-containers.mjs',
  'scripts/lib/sql-arms-attempts.mjs',
  'scripts/lib/sql-arms-exec.mjs',
  'scripts/lib/sql-arms-run-all.mjs',
  'scripts/lib/sql-arms-sentinel.mjs',
  'scripts/lib/sql-arms-shard.mjs',
  'scripts/lib/sql-arms-slots.mjs', // `--all` queues for a machine-wide slot (#1467)
  'scripts/pipeline/lib/locks.mjs', // the lock library sql-arms-slots.mjs is built on
  'scripts/lib/sql-arms-frozen.mjs', // the frozen-proof registry and skip rule `--all --skip-frozen` applies

  // The local result cache (CACHE_SHARED_INPUTS in scripts/lib/sql-arms-cache.mjs): editing any of it changes every cache key, so a PR
  // that touches the cache is judged by a real run, never by its own (possibly broken) cache. sql-arms-completeness.mjs is the tracer.
  'scripts/lib/sql-arms-cache.mjs',
  'scripts/lib/sql-arms-trace-child.mjs',
  'scripts/lib/sql-arms-completeness.mjs',
  'scripts/lib/sql-arms-step.mjs',
  'scripts/verify-sql-arms-cached.mjs',

  // The query of the weekly catalog_checker check: the 20270415100200 arm imports it.
  'scripts/lib/catalog-checker-invariant.mjs',

  // Non-SQL inputs that specs read.
  'lib/movements/status-transitions.ts',
  'lib/option-lists/normalisation-cases.json',
  'lib/movements/attachment-ref.fixture.json',
  'lib/storage/media-ref.fixture.json',
  '__tests__/fixtures/sa-corrections/golden.json', // the SA sound-off corrections golden cases (20261010100100 spec)

  // The rule's own inputs: the rule and the CI job that must keep running the arms. The step applying the rule (sql-arms-step.mjs) is
  // listed with the cache above; scripts/verify.mjs is NOT an input, because CI calls the runner directly.
  'scripts/lib/sql-arms-deps.mjs',
  'scripts/sql-arms-ci-pass-key.mjs', // CI's shard pass lookup (migration-replay.yml): editing the skip rule must re-run the arms
  '.github/workflows/migration-replay.yml',
])

/**
 * Same semantics as `matchesPath` in expected-checks.mjs (copied, not imported — see the header): `dir/**` is a
 * prefix match INCLUDING the slash, so `supabase/migrations-old/x` does not match `supabase/migrations/**`.
 * @param {string} glob
 * @param {string} path
 */
export function matchesDep(glob, path) {
  if (glob.endsWith('/**')) return path.startsWith(glob.slice(0, -2))
  return path === glob
}

/** The first path matching any dependency glob, or null. @param {string[]} paths */
function firstDependency(paths) {
  for (const p of paths) {
    if (typeof p === 'string' && SQL_ARMS_DEP_GLOBS.some((g) => matchesDep(g, p))) return p
  }
  return null
}

/** True when any of the paths is an input of the sql-arms step. @param {string[]} paths */
export function needsSqlArms(paths) {
  return firstDependency(paths) !== null
}

/**
 * Decide whether the local full verify may skip `sql-arms`. Pure; skip:true only when every condition holds, and every
 * other answer names the first condition that failed, and carries a machine-readable `kind` for it (a stable name for the reason, so
 * callers never match on the text): 'not-full' | 'ci-env' | 'forced' | 'no-merge-base' | 'no-branch' | 'default-branch' | 'git-error' |
 * 'no-changes' | 'deps-changed'. Only 'deps-changed' means a CI run of the arms would follow (scripts/verify.mjs --defer relies on it).
 * @param {{
 *   mode?: string,
 *   env?: Record<string, string | undefined>,
 *   mergeBase?: string | null,
 *   branch?: string | null,
 *   defaultBranch?: string,
 *   changed?: { ok?: boolean, paths?: string[], error?: string } | null,
 * }} input
 * @returns {{ skip: boolean, reason: string, kind?: string }}
 */
export function sqlArmsSkipDecision({ mode, env, mergeBase, branch, defaultBranch, changed } = {}) {
  const run = (kind, reason) => ({ skip: false, reason, kind })
  if (mode !== 'full') return run('not-full', `mode is ${mode === undefined ? 'unset' : mode}, not full: only the full verify may skip`)
  if (env?.CI !== undefined && env.CI !== '') return run('ci-env', 'CI is set: the arms always run in CI')
  if (env?.VERIFY_SQL_ARMS === 'always') return run('forced', 'VERIFY_SQL_ARMS=always')
  if (typeof mergeBase !== 'string' || !/^[0-9a-f]{40}$/.test(mergeBase)) return run('no-merge-base', 'no merge-base with origin/main')
  if (typeof branch !== 'string' || branch === '') return run('no-branch', 'could not tell which branch is checked out')
  if (branch === defaultBranch) return run('default-branch', `on ${defaultBranch}`)
  if (!changed || changed.ok !== true) return run('git-error', `git could not list changed files: ${changed?.error ?? 'no result'}`)
  if (!Array.isArray(changed.paths) || changed.paths.length === 0) return run('no-changes', 'nothing changed vs the merge-base')
  const dep = firstDependency(changed.paths)
  if (dep !== null) return run('deps-changed', `a sql-arms dependency changed: ${dep}`)
  return { skip: true, reason: `no sql-arms dependency changed vs origin/main @ ${mergeBase.slice(0, 7)}` }
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.error) return { ok: false, error: `git ${args[0]}: ${r.error.message}` }
  if (r.status !== 0) {
    const detail = (r.stderr || '').trim().split('\n')[0] || `exit ${r.status}`
    return { ok: false, error: `git ${args[0]}: ${detail}` }
  }
  return { ok: true, out: r.stdout }
}

const splitNul = (s) => s.split('\0').filter((p) => p !== '')

/**
 * Every path that differs from `base` in the working tree: committed, staged and unstaged changes (deletions included;
 * both names of a rename, because of --no-renames) plus untracked files that are not ignored (the whole repo, whatever `cwd` is: `-- ':/'`). NUL-delimited, so odd
 * filenames survive. Never falls back to anything else when `base` is missing.
 * @param {{ cwd?: string, base: string }} opts
 * @returns {{ ok: boolean, paths: string[], error?: string }}
 */
export function listChangedPaths({ cwd, base } = {}) {
  if (typeof base !== 'string' || base === '') return { ok: false, paths: [], error: 'no base to diff against' }
  const diff = git(cwd, ['diff', '-z', '--name-only', '--no-renames', base, '--'])
  if (!diff.ok) return { ok: false, paths: [], error: diff.error }
  const others = git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--full-name', '--', ':/'])
  if (!others.ok) return { ok: false, paths: [], error: others.error }
  const paths = [...new Set([...splitNul(diff.out), ...splitNul(others.out)])].sort()
  return { ok: true, paths }
}

/** The checked-out branch (`HEAD` when detached), or null when git cannot say. @param {{ cwd?: string }} [opts] */
export function currentBranch({ cwd } = {}) {
  const r = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!r.ok) return null
  const name = r.out.trim()
  return name === '' ? null : name
}
