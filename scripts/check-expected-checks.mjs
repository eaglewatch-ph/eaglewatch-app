#!/usr/bin/env node
// Static guard: every gating workflow must be REGISTERED in
// scripts/lib/expected-checks.mjs, and every registration must still point at a
// job that exists.
//
// WHY: this repo has no required status checks (private repo, Free plan — the
// branch-protection and rulesets APIs both answer 403), so a workflow going red
// cannot block a merge. scripts/lib/expected-checks.mjs is the substitute: it
// re-derives, from a PR's changed files, which checks that PR was OBLIGED to
// report, and `npm run merge` refuses to merge when one is missing. A guard that
// is not in that file is advisory — it can go red and nothing happens.
//
// That is exactly how the Vitest gap survived: `npm test` ran nowhere in CI for
// months, and because nothing enumerated "the checks that must exist", there was
// no place for its absence to show up. This guard makes the enumeration
// self-checking, in twelve directions:
//
//   1. UNREGISTERED — a workflow with a `pull_request:` trigger whose path is
//      not in EXPECTED_CHECKS and not in KNOWN_NON_GATES below. Adding a new
//      gate now forces a deliberate decision: register it, or say in writing why
//      it is not a gate.
//   2. ORPHANED — a registration whose workflow file is gone, or whose `name`
//      no longer matches any job `name:` in that workflow. The registered name
//      is matched against `gh pr checks --json name`, which returns the JOB
//      name — so renaming a job silently makes its registration unsatisfiable,
//      and the check would be treated as "never reported" forever.
//   3. ADVISORY ROT — an ADVISORY_CHECKS entry with no reason, one that is also
//      a registered gate, one naming a job nothing defines, or one whose
//      workflow is not itself a KNOWN_NON_GATE. That is the entry that buys
//      silence, so it gets the strictest checking.
//   4. UNPARSED — a workflow whose `jobs:` block the job walker could not read.
//      Directions 2 and 3 both treat "no such job" as a finding, which is only
//      sound while the walker can actually read the file: a workflow it cannot
//      walk resolves nothing and looks exactly like a clean one.
//   5. UNREGISTERED JOB — a job inside a GATING workflow that is neither
//      registered, nor advisory, nor in NON_GATING_JOBS. Direction 1 keys on the
//      WORKFLOW, so a file counts as covered the moment ANY one of its jobs is
//      registered; deleting a second job's registration leaves the file still
//      registered and that job quietly un-obliged, with nothing to say so.
//      Direction 2 cannot see it either — it walks the registrations that exist
//      and asks whether each resolves, and a deleted one is nothing to walk.
//      This is the same class of hole as the one the relation-grant arm closed:
//      a guard that looks like it covers a surface and covers a narrower one.
//   6. EXEMPTION ROT — a NON_GATING_JOBS entry that suppresses nothing: no
//      reason, a malformed key, a missing workflow, a job nothing defines, a
//      contradiction with a registration, or a file KNOWN_NON_GATES already
//      excuses whole. Direction 5's only silencer, so it gets Direction 3's
//      treatment.
//   7. PATHS DRIFT — expected-checks.mjs duplicates each workflow's
//      `on.pull_request.paths` (no YAML parser is a dependency), and a list that
//      drifts silently under- or over-obliges a PR: the workflow runs without
//      `npm run merge` knowing it was needed, or a registered check is awaited
//      that never runs. This compares the two lists (and the workflow's own
//      `push.paths` against its `pull_request.paths`). The reader accepts one
//      strict block shape and REFUSES anything else; a refusal is itself a
//      finding, so a wrong parse cannot fail open.
//      Since 2026-10-06 a registration can instead say `when: 'always'`
//      (branch protection will REQUIRE those checks, and a required check behind
//      a path filter blocks every PR outside it forever).
//      For those the direction inverts: the workflow must have NO
//      `pull_request.paths`. A registration that is neither paths nor `when`
//      (it obliges nothing) or both (the paths are dead) is a finding too.
//   8. DOCS-ONLY ROUTING — a `skipsDocsOnly: true` registration (checks.yml's
//      `Typecheck + Vitest`, whose STEPS skip on a docs-only PR while the job still
//      reports success) must still run scripts/ci-docs-only.mjs (the CLI over the
//      one isDocsOnly()), define the step id it gates on, and put
//      `steps.<id>.outputs.run != 'false'` on every step after it. The rule is
//      shared by import, never copied into shell, because a copy drifts, and a
//      mis-wired skip is a GREEN check on a PR whose suite never ran.
//   9. REQUIRED REPORTING (merge queue) — every `when: 'always'` check-run registration has `merge_group` in its
//      workflow; the status registrations reach a queue commit through queue-guards.yml (workflow_run on
//      `Queue intake`), which must exist next to queue-intake.yml (`merge_group`).
//  10. STATUS WRITERS — `statuses: write` / `write-all` only in pipeline-guards.yml and queue-guards.yml.
//  11. NOTHING UNAGGREGATED — every job of a workflow triggered by `merge_group` is a required check
//      (.claude/pipeline.yml ci.required_checks), is aggregated by one (its `needs`), is a NON_GATING_JOBS leg of a
//      workflow with a required job, or is `Queue intake`. A failed non-required check is read by `Queue gate`.
//  12. TRUSTED INPUTS — queue-gate.yml has no workflow_dispatch and no other workflow has a job named `Queue gate`;
//      its `decide` / `gate` script checkouts take the default branch, never the queue commit; the base-sha decision
//      checkouts of the workflows it calls keep their ref.
//   9–12 are inert until the queue is part of the repo (queueModeActive); with no queue files and no queue registration
//   lint:checks behaves as before.
//
// TWO SCOPES, not one — see the docblock of expected-checks-matchers.mjs. The
// pull_request-trigger predicate reads RAW text and deliberately OVER-flags,
// because a trigger it cannot see silently removes a merge gate. Job resolution
// reads STRUCTURE — a small indentation-aware YAML walker — because a DECOY
// that resolves a registration silently makes it unsatisfiable.
//
// Job resolution used to be grep-grade too, a pair of regexes over raw text,
// and 13 fail-open shapes were measured against it before this rewrite: a
// `run: |` heredoc line, a split-dash step's `name:`, an upload-artifact
// `with: name:`, a job-level `env: name:`, a 2-space job key inside a top-level
// block scalar, and — on the trigger side — a quoted `"pull_request":`, a
// 4-space-indented one, a block-sequence `on:` list and a plain-scalar
// `on: pull_request`. Each read identically to the thing being ABSENT, so the
// guard's verdict could not change in either direction. A regex cannot separate
// a job's `name:` from an artifact's, because that distinction IS indentation.
//
// The walker is still not a YAML library, so it fails CLOSED (Direction 4), and
// the `paths:` reader behind Direction 7 does the same: it refuses every shape
// it does not know (flow sequences, anchors, `paths-ignore`, block scalars, tabs,
// odd indents) and reports the refusal rather than skipping the workflow.
//
// The matchers themselves (the pull_request-trigger predicate, the YAML noise
// stripper, the `jobs:` walker, and the seven pure "which registrations are
// broken" analysis functions) live in scripts/lib/expected-checks-matchers.mjs
// — split out for the same reason scripts/lib/tap-target-matchers.mjs was: this guard is the
// meta-guard everything else depends on, so its matchers need to be unit
// testable on their own, with tests that pin what must NOT match rather than
// just what should.
//
// Usage: node scripts/check-expected-checks.mjs

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { EXPECTED_CHECKS, ADVISORY_CHECKS, NON_GATING_JOBS } from './lib/expected-checks.mjs'
import {
  KNOWN_NON_GATES,
  unregisteredWorkflows,
  unregisteredJobs,
  orphanedRegistrations,
  statusNameCollisions,
  advisoryProblems,
  nonGatingJobProblems,
  unparsedJobBlocks,
  pathDriftProblems,
  docsOnlySkipProblems,
  listRootTsFiles,
  queueModeActive,
  mergeGroupReportingProblems,
  statusWriterProblems,
  mergeGroupJobProblems,
  requiredChecksProblems,
  readRequiredChecks,
  queueGateTrustProblems,
  actionsWriterProblems,
  queueSweepTrustProblems,
} from './lib/expected-checks-matchers.mjs'

const WORKFLOW_DIR = '.github/workflows'

// Read every workflow once, keyed by its full relative path (matching
// EXPECTED_CHECKS' `workflow` field), and hand the whole thing to the pure
// analysis functions below. A registration whose `workflow` is not a key in
// this Map points at a file that does not exist — the same thing `existsSync`
// answering false meant before this was split out.
const workflowFiles = readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f)).sort()
const workflowBodiesByFile = new Map(
  workflowFiles.map((file) => [`${WORKFLOW_DIR}/${file}`, readFileSync(`${WORKFLOW_DIR}/${file}`, 'utf-8')]),
)

const problems = []

// ── Direction 1: every gating workflow is registered ────────────────────────
const registeredWorkflowPaths = new Set(EXPECTED_CHECKS.map((c) => c.workflow))
problems.push(...unregisteredWorkflows(workflowBodiesByFile, registeredWorkflowPaths, KNOWN_NON_GATES))

// ── Direction 2: every registration still resolves to a real job ────────────
problems.push(...orphanedRegistrations(EXPECTED_CHECKS, workflowBodiesByFile))

// ── Direction 2b: no job is named like a status-only registration ───────────
// A same-name check run cannot satisfy a commit-status verdict (the gate ignores it),
// so such a job is dead weight that reads as a guard, or an impersonation.
problems.push(...statusNameCollisions(EXPECTED_CHECKS, workflowBodiesByFile))

// ── Direction 3: every advisory check is a real, non-gating job ─────────────
// ADVISORY_CHECKS is the one place a red check is allowed to NOT block a merge,
// so it is the one place a mistake buys silence. Three ways it can rot:
// promoting something that is actually a gate, naming a job that no longer
// exists (the entry then protects nothing, and nobody finds out), or pointing
// at a workflow that IS a gate.
const expectedNames = new Set(EXPECTED_CHECKS.map((c) => c.name))
problems.push(
  ...advisoryProblems(ADVISORY_CHECKS, expectedNames, workflowBodiesByFile, KNOWN_NON_GATES, WORKFLOW_DIR),
)

// ── Direction 4: the job walker could actually READ every workflow ──────────
// Directions 2 and 3 both answer "does a job with this name exist", and both
// read "no such job" as a finding. That is only sound while the walker can
// read the file — a workflow it cannot parse yields no jobs at all, which
// resolves nothing and looks identical to a clean parse. So anything it did
// not recognise is reported by name rather than skipped, the same fail-CLOSED
// backstop check-cron-registry.mjs grew after its literal parser could return
// zero entries AND zero problems.
problems.push(...unparsedJobBlocks(workflowBodiesByFile))

// ── Direction 5: every JOB in a gating workflow is accounted for ────────────
// Direction 1 above answers "is this FILE registered", which a workflow passes
// on the strength of one registered job while a sibling goes un-obliged. This
// asks the question one level down, where the merge gate actually lives.
problems.push(
  ...unregisteredJobs(workflowBodiesByFile, EXPECTED_CHECKS, ADVISORY_CHECKS, KNOWN_NON_GATES, NON_GATING_JOBS),
)

// ── Direction 6: every per-job exemption still suppresses something ─────────
// NON_GATING_JOBS is the only way to silence Direction 5, so it rots the same
// way ADVISORY_CHECKS does and is checked the same way.
problems.push(
  ...nonGatingJobProblems(NON_GATING_JOBS, workflowBodiesByFile, EXPECTED_CHECKS, KNOWN_NON_GATES, WORKFLOW_DIR),
)

// ── Direction 7: the duplicated `paths:` lists still match ──────────────────
// expected-checks.mjs duplicates each workflow's on.pull_request.paths (no YAML
// parser is a dependency). A list that drifts silently under- or over-obliges
// a PR. The reader is strict and REFUSES any shape it does not know, and a
// refusal is a finding — so a wrong parse can no longer fail open.
//
// `*.ts` in a workflow list means "every root-level .ts file"; ask git which
// are tracked. Outside a git work tree (the end-to-end test copies this script
// into a bare temp dir) fall back to listing the cwd: git is only the more
// precise source, and a wrong list there shows up as drift, not silence. ONLY
// that case (and git missing) falls back — any other git failure is rethrown
// (see listRootTsFiles).
const rootTsFiles = listRootTsFiles(
  () =>
    execFileSync('git', ['ls-files', '*.ts'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], // stderr piped so "not a git repository" is visible to the fallback test
      env: { ...process.env, LC_ALL: 'C' },
    }),
  () => readdirSync('.'),
)
problems.push(...pathDriftProblems(EXPECTED_CHECKS, workflowBodiesByFile, rootTsFiles))

// ── Direction 8: a skipsDocsOnly workflow still uses the one classifier ────
problems.push(...docsOnlySkipProblems(EXPECTED_CHECKS, workflowBodiesByFile))

// ── Directions 9–12: the merge queue ────────────────────────────────────────
// Directions 10 and 12d's `actions: write` tripwire are always on. 9, 11 and 12 (12d: the sweep's shape) describe the queue's wiring and run once any queue file or
// registration exists: a queue that is half-removed is exactly the state they exist to catch.
problems.push(...statusWriterProblems(workflowBodiesByFile))
problems.push(...actionsWriterProblems(workflowBodiesByFile))
if (queueModeActive(EXPECTED_CHECKS, workflowBodiesByFile)) {
  problems.push(...mergeGroupReportingProblems(EXPECTED_CHECKS, workflowBodiesByFile))

  // No network in lint: the required checks are the repo's own record of branch protection (ci.required_checks).
  const PIPELINE_YML = '.claude/pipeline.yml'
  const required = existsSync(PIPELINE_YML) ? readRequiredChecks(readFileSync(PIPELINE_YML, 'utf-8')) : null
  problems.push(...requiredChecksProblems(required))
  problems.push(...mergeGroupJobProblems(workflowBodiesByFile, required ?? [], NON_GATING_JOBS))

  // Direction 12c compares with the default branch's copy of the called workflows when git can show it. A shallow
  // checkout has no such ref; the pinned BASE_REF_CHECKOUTS still hold there.
  // A file new on this branch has no copy there and is simply not compared.
  const baseBodies = new Map()
  const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  let baseRef = null
  for (const candidate of ['origin/main', 'main']) {
    try {
      git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`])
      baseRef = candidate
      break
    } catch {
      // not a git work tree, or no such ref: the pinned checkouts still hold
    }
  }
  if (baseRef) {
    for (const rel of workflowBodiesByFile.keys()) {
      try {
        baseBodies.set(rel, git(['show', `${baseRef}:${rel}`]))
      } catch {
        // the file is new on this branch
      }
    }
  }
  problems.push(...queueGateTrustProblems(workflowBodiesByFile, { baseBodies }))
  problems.push(...queueSweepTrustProblems(workflowBodiesByFile))
}

if (problems.length > 0) {
  console.error('check-expected-checks: FAIL\n')
  for (const p of problems) console.error(`  • ${p}\n`)
  console.error(
    `${problems.length} problem(s). See scripts/check-expected-checks.mjs header, ` +
      `and .github/workflows/README.md for the enforced-guard list.`,
  )
  process.exit(1)
}

console.log(
  `check-expected-checks: OK (${EXPECTED_CHECKS.length} registered gates, ` +
    `${ADVISORY_CHECKS.size} advisory, ${NON_GATING_JOBS.size} non-gating jobs)`,
)
