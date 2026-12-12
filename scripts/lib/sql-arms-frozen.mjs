// Frozen SQL-arms proofs — the registry and the pure rule behind `node scripts/verify-sql-arms.mjs --all --skip-frozen
// --base <ref>`, plus the small git helpers that feed it.
//
// WHY. `--all` re-runs EVERY spec on every migration PR (about 61 of them, sequentially) so an OLD spec going stale is
// caught: a renamed migration behind a `payloadFrom`, a fixture that drifted from its schema. That is right for a live
// proof and wasteful for a FROZEN one. The B1 RLS differential (scripts/sql-arms/20261013090600-rls-b1-differential.mjs)
// takes up to 10 minutes of the CI job, yet B1 is applied to production and every file the differential reads is final:
// re-running it proves the same bit again unless one of those files moved. This registry lets a spec opt in to being
// skipped when — and only when — a positive, complete check shows that NONE of its inputs changed.
//
// FAIL CLOSED. Every way this rule can fail to be sure answers "run it": no list of changed files (git could not say, no
// base), a malformed registry entry, a changed path equal to any input of the spec or to any SHARED input, a spec that is
// not registered. Only a positive answer skips. The cost of a wrong "run" is minutes; the cost of a wrong "skip" is a
// green job that proves nothing, which is the silent-green shape the whole SQL-arms machinery exists to stop.
//
// EXACT FILES, NEVER GLOBS. An entry lists the exact repo-relative FILES its spec reads, directly or through an import. A
// glob such as `docs/rls/batches/**` or `supabase/migrations/**` would make the proof re-run whenever an unrelated batch
// or migration changed (defeating the point) and would hide a forgotten input behind a coincidental match; a literal list
// that is too short fails the other way, so scripts/__tests__/sql-arms-frozen.test.ts walks the spec's import closure and
// string-literal paths and fails when one is missing from `inputs`. A registry path that does not exist is a STALE
// registry — the runner exits 2 rather than skip against a file that is no longer there.
//
// SHARED INPUTS change what EVERY spec means (the runner, the libs it imports, this file, the workflow that runs it), so
// any of them changing forces every frozen spec to run. This file is itself one: editing the registry or the rule re-runs
// everything once.
//
// This file imports node builtins ONLY (the same rule as scripts/lib/sql-arms-deps.mjs): a repo import here would widen
// its own dependency set. It is in SQL_ARMS_DEP_GLOBS, in migration-replay.yml's pull_request paths and in both lists of
// scripts/lib/expected-checks.mjs, because the runner imports it.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * @typedef {{ spec: string, inputs: readonly string[], frozen: string, pr: string }} FrozenProof
 *   spec    repo-relative path of the spec under scripts/sql-arms/
 *   inputs  EVERY repo file the spec reads, directly or transitively — exact paths, no globs. Include the spec itself.
 *   frozen  YYYY-MM-DD the proof was frozen (the day its subject went to production)
 *   pr      the PR that shipped what the spec proves
 */

/** @type {readonly FrozenProof[]} */
export const FROZEN_PROOFS = Object.freeze([
  Object.freeze({
    spec: 'scripts/sql-arms/20261013090600-rls-b1-differential.mjs',
    frozen: '2026-10-14',
    pr: '#1491',
    inputs: Object.freeze([
      'scripts/sql-arms/20261013090600-rls-b1-differential.mjs',
      // the differential harness and the generator modules the spec imports (b1.mjs -> rls-differential.mjs ->
      // batch-lib.mjs -> admin-tier-matchers.mjs / check-unit-template.mjs -> dry-run-wrap.mjs / sections.mjs)
      'scripts/lib/rls-differential.mjs',
      'scripts/lib/admin-tier-matchers.mjs',
      'scripts/rls-admin-tier/batches/b1.mjs',
      'scripts/rls-admin-tier/batch-lib.mjs',
      'scripts/rls-admin-tier/check-unit-template.mjs',
      'scripts/rls-admin-tier/dry-run-wrap.mjs',
      'scripts/rls-admin-tier/sections.mjs',
      // the prod catalog dump and the baseline snapshot the fixture is built from
      'docs/rls/batches/b1.prod.json',
      'docs/rls/batches/b1.baseline-before.json',
      // the payload: the seven real B1 units (U1-U6 and A1), read in this order
      'supabase/migrations/20261013090000_rls_b1_u1_employee_records.sql',
      'supabase/migrations/20261013090100_rls_b1_u2_employee_reviews.sql',
      'supabase/migrations/20261013090200_rls_b1_u3_discipline.sql',
      'supabase/migrations/20261013090300_rls_b1_u4_requests_profiles.sql',
      'supabase/migrations/20261013090400_rls_b1_u5_audits_backfills.sql',
      'supabase/migrations/20261013090500_rls_b1_u6_employees.sql',
      'supabase/migrations/20261013090600_rls_b1_a1_active_user.sql',
      // the restore runbook one arm executes
      'docs/runbooks/2026-10-13-rls-b1-restore.sql',
    ]),
  }),
  Object.freeze({
    spec: 'scripts/sql-arms/20261030090700-rls-b2-differential.mjs',
    frozen: '2026-10-30',
    pr: '#1589',
    inputs: Object.freeze([
      'scripts/sql-arms/20261030090700-rls-b2-differential.mjs',
      // the differential harness and the generator modules the spec imports (b2.mjs -> rls-differential.mjs ->
      // batch-lib.mjs -> admin-tier-matchers.mjs / check-unit-template.mjs -> dry-run-wrap.mjs / sections.mjs)
      'scripts/lib/rls-differential.mjs',
      'scripts/lib/admin-tier-matchers.mjs',
      'scripts/rls-admin-tier/batches/b2.mjs',
      'scripts/rls-admin-tier/batch-lib.mjs',
      'scripts/rls-admin-tier/check-unit-template.mjs',
      'scripts/rls-admin-tier/dry-run-wrap.mjs',
      'scripts/rls-admin-tier/sections.mjs',
      // the prod catalog dump and the baseline snapshot the fixture is built from
      'docs/rls/batches/b2.prod.json',
      'docs/rls/batches/b2.baseline-before.json',
      // the payload: the eight real B2 units (U1-U7 and A2), read in this order
      'supabase/migrations/20261030090000_rls_b2_u1_clients_master.sql',
      'supabase/migrations/20261030090100_rls_b2_u2_detachment_config.sql',
      'supabase/migrations/20261030090200_rls_b2_u3_shifts_rosters.sql',
      'supabase/migrations/20261030090300_rls_b2_u4_movements_requests.sql',
      'supabase/migrations/20261030090400_rls_b2_u5_ddo_idof_imports.sql',
      'supabase/migrations/20261030090500_rls_b2_u6_detachment_supervisors.sql',
      'supabase/migrations/20261030090600_rls_b2_u7_detachments.sql',
      'supabase/migrations/20261030090700_rls_b2_a2_active_user.sql',
      // the restore runbook the restore arms execute
      'docs/runbooks/2026-10-29-rls-b2-restore.sql',
    ]),
  }),
  Object.freeze({
    spec: 'scripts/sql-arms/20261216090800-rls-b3a-differential.mjs',
    frozen: '2026-11-24',
    pr: '#2337',
    inputs: Object.freeze([
      'scripts/sql-arms/20261216090800-rls-b3a-differential.mjs',
      // the differential harness and the generator modules the spec imports (b3a.mjs -> rls-differential.mjs ->
      // batch-lib.mjs -> admin-tier-matchers.mjs / check-unit-template.mjs -> dry-run-wrap.mjs / sections.mjs)
      'scripts/lib/rls-differential.mjs',
      'scripts/lib/admin-tier-matchers.mjs',
      'scripts/rls-admin-tier/batches/b3a.mjs',
      'scripts/rls-admin-tier/batch-lib.mjs',
      'scripts/rls-admin-tier/check-unit-template.mjs',
      'scripts/rls-admin-tier/dry-run-wrap.mjs',
      'scripts/rls-admin-tier/sections.mjs',
      // the prod catalog dump and the baseline snapshot the fixture is built from
      'docs/rls/batches/b3a.prod.json',
      'docs/rls/batches/b3a.baseline-before.json',
      // the payload: the eight real B3a units (U1-U8), read in this order
      'supabase/migrations/20261216090000_rls_b3a_u1_biometrics.sql',
      'supabase/migrations/20261216090100_rls_b3a_u2_dar_support.sql',
      'supabase/migrations/20261216090200_rls_b3a_u3_time_reports.sql',
      'supabase/migrations/20261216090300_rls_b3a_u4_non_conforming.sql',
      'supabase/migrations/20261216090400_rls_b3a_u5_sa_dmc_kpi.sql',
      'supabase/migrations/20261216090500_rls_b3a_u6_sa_soundoffs.sql',
      'supabase/migrations/20261216090600_rls_b3a_u7_dar_entries.sql',
      'supabase/migrations/20261216090700_rls_b3a_u8_dar_supervisor_coverage.sql',
      // the restore runbook the restore arms execute
      'docs/runbooks/2026-11-17-rls-b3a-restore.sql',
    ]),
  }),
])

/**
 * Files that change what EVERY spec means: the runner, each lib it imports (and the lock library one of them is built
 * on), this file, and the workflow that runs the job. Any of them changing forces every frozen spec to run.
 * @type {readonly string[]}
 */
export const FROZEN_SHARED_INPUTS = Object.freeze([
  'scripts/verify-sql-arms.mjs',
  'scripts/lib/sql-arms-containers.mjs',
  'scripts/lib/sql-arms-attempts.mjs',
  'scripts/lib/sql-arms-exec.mjs',
  'scripts/lib/sql-arms-run-all.mjs',
  'scripts/lib/sql-arms-sentinel.mjs',
  'scripts/lib/sql-arms-slots.mjs',
  'scripts/pipeline/lib/locks.mjs',
  'scripts/lib/sql-arms-frozen.mjs',
  'scripts/lib/sql-arms-shard.mjs',
  '.github/workflows/migration-replay.yml',
])

const SPEC_DIR = 'scripts/sql-arms/'
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1)
const isStrings = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string' && x !== '')
const GLOB_CHARS = /[*?[\]{}]/

/**
 * Which frozen specs may be skipped? Pure. A frozen spec is skipped ONLY when `changed` is a real array of path strings
 * and none of them equals one of the spec's inputs or one of the shared inputs (exact string equality: git reports
 * repo-relative, forward-slash paths). Everything else runs.
 * @param {{ frozen?: readonly FrozenProof[], shared?: readonly string[], changed?: readonly string[] | null }} input
 * @returns {{ skip: Set<string>, run: string[], reasons: Record<string, string> }}
 *   skip     spec file NAMES (as listed by `--all`) that may be skipped
 *   run      names of registered specs that must run, with `reasons[name]` saying why
 */
export function frozenSkipDecision({ frozen, shared, changed } = {}) {
  /** @type {Set<string>} */
  const skip = new Set()
  /** @type {string[]} */
  const run = []
  /** @type {Record<string, string>} */
  const reasons = {}
  if (!Array.isArray(frozen)) return { skip, run, reasons }

  // One uncertain fact about `changed` or `shared` makes every frozen spec run: the rule cannot tell what moved.
  let uncertain = null
  if (!Array.isArray(changed)) uncertain = 'the list of changed files is unavailable'
  else if (!changed.every((p) => typeof p === 'string')) uncertain = 'the list of changed files is malformed'
  else if (!isStrings(shared)) uncertain = 'the shared-input list is malformed'
  const changedSet = new Set(uncertain === null ? changed : [])
  const sharedHit = uncertain === null ? shared.find((p) => changedSet.has(p)) : undefined

  for (const entry of frozen) {
    const spec = typeof entry?.spec === 'string' ? entry.spec : ''
    const name = spec === '' ? '(unnamed entry)' : baseName(spec)
    const decide = (reason) => { run.push(name); reasons[name] = reason }
    if (spec === '') { decide('registry entry has no spec path'); continue }
    if (!isStrings(entry.inputs) || entry.inputs.length === 0) { decide('registry entry has no usable inputs list'); continue }
    if (uncertain !== null) { decide(uncertain); continue }
    if (sharedHit !== undefined) { decide(`a shared input changed: ${sharedHit}`); continue }
    const own = entry.inputs.find((p) => changedSet.has(p))
    if (own !== undefined) { decide(`an input changed: ${own}`); continue }
    skip.add(name)
    reasons[name] = 'no input changed'
  }
  return { skip, run, reasons }
}

// The one fs use in this file: an EXISTENCE check of the registry's own paths (scripts/lib/sql-arms-completeness.mjs
// KNOWN_RUNNER_FS classifies it). It decides only whether to refuse a skip with exit 2 and reads no content.
function fileExists(abs) {
  return fs.existsSync(abs)
}

/**
 * Problems with the registry itself — empty means well formed and in step with the tree. Checked before ANY skip, because
 * a skip decided against a file that is gone (renamed, deleted) would be a skip decided against nothing.
 * @param {{ frozen: readonly FrozenProof[], shared: readonly string[], root?: string, exists?: (abs: string) => boolean }} o
 * @returns {string[]}
 */
export function registryProblems({ frozen, shared, root = '.', exists = fileExists } = {}) {
  const problems = []
  const need = (rel, what) => { if (!exists(path.join(root, rel))) problems.push(`${what} does not exist: ${rel}`) }
  if (!Array.isArray(frozen)) return ['FROZEN_PROOFS is not an array']
  if (!isStrings(shared)) problems.push('FROZEN_SHARED_INPUTS is not a list of paths')
  else for (const p of shared) need(p, 'shared input')
  const seen = new Set()
  for (const e of frozen) {
    const spec = e?.spec
    if (typeof spec !== 'string' || !spec.startsWith(SPEC_DIR) || !spec.endsWith('.mjs') || spec.slice(SPEC_DIR.length).includes('/')) {
      problems.push(`registry entry has no valid spec path under ${SPEC_DIR}: ${JSON.stringify(spec)}`)
      continue
    }
    if (seen.has(spec)) problems.push(`${spec} is registered twice`)
    seen.add(spec)
    if (typeof e.frozen !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.frozen)) problems.push(`${spec}: frozen date must be YYYY-MM-DD`)
    if (typeof e.pr !== 'string' || e.pr === '') problems.push(`${spec}: pr is missing`)
    need(spec, 'frozen spec')
    if (!isStrings(e.inputs) || e.inputs.length === 0) { problems.push(`${spec}: inputs must be a non-empty list of paths`); continue }
    if (!e.inputs.includes(spec)) problems.push(`${spec}: the spec itself must be one of its inputs`)
    for (const p of e.inputs) {
      if (GLOB_CHARS.test(p) || p.endsWith('/')) problems.push(`${spec}: input is a glob or a directory, not an exact file: ${p}`)
      else need(p, `${spec}: input`)
    }
  }
  return problems
}

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'diff.relative=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.error || r.status !== 0) return null
  return r.stdout
}

const splitNul = (s) => s.split('\0').filter((p) => p !== '')

/**
 * The full commit id `base` names, or null when it is not a commit (or git failed). A name starting with `-` is refused
 * so a ref can never be read as an option.
 * @param {{ cwd?: string, base: string }} opts
 * @returns {string | null}
 */
export function resolveBase({ cwd, base } = {}) {
  if (typeof base !== 'string' || base === '' || base.startsWith('-')) return null
  const out = git(cwd, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])
  const sha = out === null ? '' : out.trim()
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null
}

/**
 * Every repo-relative path that differs from `base` in the WORKING TREE — committed, staged and unstaged changes
 * (deletions included; both names of a rename, because of --no-renames) plus untracked files that are not ignored — or
 * null on ANY git error or when `base` is not a commit. null means "cannot tell", never "nothing changed"; the caller
 * must then run everything. The working tree (not HEAD) is compared so an uncommitted edit to a frozen input also counts.
 * @param {{ cwd?: string, base: string }} opts
 * @returns {string[] | null}
 */
export function listChangedSince({ cwd, base } = {}) {
  const sha = resolveBase({ cwd, base })
  if (sha === null) return null
  const diff = git(cwd, ['diff', '-z', '--name-only', '--no-renames', sha, '--'])
  if (diff === null) return null
  const others = git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--full-name', '--', ':/'])
  if (others === null) return null
  return [...new Set([...splitNul(diff), ...splitNul(others)])].sort()
}
