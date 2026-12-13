// The "always" obligation and the docs-only step skip, end to end.
//
// WHY THEY EXIST. GitHub branch protection will REQUIRE four checks (Static
// guards, Typecheck + Vitest, Test integrity, Hard-stop scan; a fifth, Cross-model review, once
// ci.review_check is on). A required workflow
// behind a `paths:` filter never reports on a PR outside the filter, which blocks
// that PR forever — so those workflows lost their filters and are registered
// `when: 'always'`. The cost lever the filter used to be is now a STEP-level skip
// at the top of checks.yml's `unit` legs (since 2026-10-07; it was a separate `decide`
// job and, before that, a job-level skip registered `when: 'not-docs-only'`; sharded in two
// 2026-11-03 and given a third leg for tsc + lints 2026-11-04, with the required `Typecheck + Vitest` now an aggregator over the legs),
// decided by ONE function (isDocsOnly) that the workflow reaches through
// scripts/ci-docs-only.mjs. The job always reports, so a docs-only PR owes and gets
// a green Typecheck + Vitest.
//
// What this file pins, dominated by NEGATIVES like its neighbours (a classifier
// that answers "docs-only" too readily silently skips the suite on a code PR — and
// now behind a GREEN check, which is why Direction 8 is strict):
//   1. the classifier table, including every shape that must NOT be docs-only;
//   2. expectedFor() — which registrations each kind of PR owes;
//   3. the CLI the workflow runs agrees with the function on that same table;
//   4. the guard directions that keep the workflow and the registry honest;
//   5. the REAL repo: checks.yml / static-guards.yml / pipeline-guards.yml still
//      match their registrations;
//   6. the REAL decide step, executed under bash against a fake `gh`.

import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { EXPECTED_CHECKS, NON_GATING_JOBS, REVIEW_CHECK, expectedFor, isDocsOnly, isDocsPath, verdictFor } from '../lib/expected-checks.mjs'
import {
  KNOWN_NON_GATES,
  docsOnlySkipProblems,
  orphanedRegistrations,
  parseTriggerPaths,
  parseWorkflowJobs,
  pathDriftProblems,
  registrationShapeProblems,
  statusNameCollisions,
  unregisteredJobs,
  unregisteredWorkflows,
} from '../lib/expected-checks-matchers.mjs'
import { parseReviewCheck } from '../lib/review-check-policy.mjs'

const names = (files: string[]) => expectedFor(files).map((c: { name: string }) => c.name)
// The pipeline-guards statuses every PR owes; Cross-model review joins the two older ones while ci.review_check is on.
const PIPELINE = ['Test integrity', 'Hard-stop scan', ...(REVIEW_CHECK ? ['Cross-model review'] : [])]

// ── 1. the classifier ───────────────────────────────────────────────────────

describe('isDocsOnly — one definition of "docs-only"', () => {
  it.each([
    [['docs/x.md'], true],
    [['README.md'], true],
    [['a/b/c.md'], true],
    [['docs/ship-reports/2026-10-06-x-ship-report.html'], true], // anything under docs/ counts
    [['docs/x.png', 'docs/y/z.json'], true],
    [['docs/x.md', 'README.md', '.github/workflows/README.md'], true],
    [['AGENTS.md'], true],
    // CLAUDE.md is CODE here: claude-md-matchers.test.ts reads it.
    [['CLAUDE.md'], false],
    [['docs/x.md', 'CLAUDE.md'], false],
    [['app/page.tsx'], false],
    [['docs/x.md', 'app/page.tsx'], false],
    [['package.json'], false],
    [['.github/workflows/checks.yml'], false],
    [['supabase/migrations/20261006000000_x.sql'], false],
    [['supabase/tests/x.test.sql'], false],
    [['scripts/check-x.mjs'], false],
    // Lookalikes that must not read as docs.
    [['docs'], false], // a FILE called docs, not the directory
    [['mydocs/x.ts'], false],
    [['app/docs/x.ts'], false], // docs/ only counts at the repo root
    [['README.md.bak'], false],
    [['notes.markdown'], false],
    [['x.MD'], false],
    // A nested CLAUDE.md is just markdown; only the root one is read by a test.
    [['app/CLAUDE.md'], true],
    // docs/audits/ is TEST INPUT, not docs: SQL arms read ci-catalog.json from it,
    // so only markdown counts as docs there. Everything else under docs/ is unchanged.
    [['docs/audits/2026-09-16-grant-drift/ci-catalog.json'], false],
    [['docs/audits/2026-09-16-grant-drift/inventory.mjs'], false],
    [['docs/audits/2026-08-18-dtr-coverage-gap.sql'], false],
    [['docs/x.md', 'docs/audits/2026-09-16-grant-drift/ci-catalog.json'], false],
    [['docs/audits/x/README.md'], true],
    [['docs/audits/2026-09-16-grant-drift/inventory.md', 'docs/x.png'], true],
    [['docs/audits.json'], true], // not under docs/audits/ — still the blanket docs/ rule
    [['docs/auditsx/data.json'], true],
    // The store-group rollback script is test input for a SQL arm (named exactly, not by directory).
    [['docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql'], false],
    [['docs/x.md', 'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql'], false],
    [[{ filename: 'docs/x.sql', previous_filename: 'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql' }], false],
    [['docs/superpowers/specs/2026-10-02-other-spec.sql'], false], // any .sql is code now (the runbook rule below)
    [['docs/superpowers/specs/2026-10-02-store-group-names-rollback.md'], true],
    // Executable SQL under docs/ is code: a SQL arm runs docs/runbooks/…-restore.sql (Codex review #1, C4).
    [['docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql'], false],
    [['docs/runbooks/x.sql'], false],
    [['docs/x.md', 'docs/runbooks/x.sql'], false],
    [['docs/runbooks/waf.md'], true], // a markdown runbook is still docs
    // FAIL CLOSED on an unreadable diff.
    [[], false],
    [[''], false],
  ])('%j → %s', (files, want) => {
    expect(isDocsOnly(files)).toBe(want)
  })

  it('fails closed on input that is not a list of paths', () => {
    for (const bad of [undefined, null, 'docs/x.md', 42, {}, [null], [42], [{}], [{ filename: '' }], [{ previous_filename: 'docs/x.md' }]]) {
      expect(isDocsOnly(bad as never), JSON.stringify(bad)).toBe(false)
    }
  })

  describe('renames carry TWO paths, and both must be docs', () => {
    it('code → docs is NOT docs-only: the code lost its file', () => {
      expect(isDocsOnly([{ filename: 'docs/moved.md', previous_filename: 'lib/old.ts' }])).toBe(false)
    })
    it('docs → code is not docs-only either', () => {
      expect(isDocsOnly([{ filename: 'lib/new.ts', previous_filename: 'docs/old.md' }])).toBe(false)
    })
    it('docs → docs is docs-only', () => {
      expect(isDocsOnly([{ filename: 'docs/b.md', previous_filename: 'docs/a.md' }])).toBe(true)
    })
    it('a non-rename (no previous_filename, or null) judges the filename alone', () => {
      expect(isDocsOnly([{ filename: 'docs/b.md' }, { filename: 'docs/c.md', previous_filename: null }])).toBe(true)
    })
    it('a rename away from CLAUDE.md is not docs-only', () => {
      expect(isDocsOnly([{ filename: 'docs/CLAUDE-old.md', previous_filename: 'CLAUDE.md' }])).toBe(false)
    })
  })

  it('isDocsPath is the per-file rule', () => {
    expect(isDocsPath('docs/a')).toBe(true)
    expect(isDocsPath('a.md')).toBe(true)
    expect(isDocsPath('CLAUDE.md')).toBe(false)
    expect(isDocsPath(undefined as never)).toBe(false)
    expect(isDocsPath('docs/audits/a/README.md')).toBe(true)
    expect(isDocsPath('docs/audits/a/ci-catalog.json')).toBe(false)
    expect(isDocsPath('docs/runbooks/x.sql')).toBe(false)
    expect(isDocsPath('docs/runbooks/x.md')).toBe(true)
  })

  it('a rename out of docs/audits/ test input is not docs-only', () => {
    expect(isDocsOnly([{ filename: 'docs/audits/a/notes.md', previous_filename: 'docs/audits/a/ci-catalog.json' }])).toBe(false)
  })
})

// ── 2. what each PR owes ────────────────────────────────────────────────────

describe('expectedFor — always and path obligations', () => {
  it('Static guards is obliged on EVERY PR — docs-only, empty, anything', () => {
    for (const files of [['docs/x.md'], ['README.md'], ['totally/unrelated.txt'], ['app/x.ts'], []]) {
      expect(names(files), JSON.stringify(files)).toContain('Static guards')
    }
  })

  it('the pipeline-guards statuses are obliged on every PR, including docs-only and an empty list', () => {
    for (const files of [['docs/x.md'], ['app/x.ts'], ['supabase/migrations/20261006000000_x.sql'], []]) {
      expect(names(files), JSON.stringify(files)).toEqual(expect.arrayContaining(PIPELINE))
    }
  })

  it('a docs-only PR owes Static guards, Typecheck + Vitest and the pipeline-guards statuses — no replay', () => {
    // Typecheck + Vitest is owed even here: its job always reports (it skips its own
    // STEPS on a docs-only PR), so a docs-only PR gets a green one, not a 'skipping'.
    expect(names(['docs/x.md', 'README.md'])).toEqual(['Static guards', 'Typecheck + Vitest', ...PIPELINE])
  })

  it('Typecheck + Vitest is obliged on EVERY PR — docs-only, CLAUDE.md, empty, anything', () => {
    for (const files of [['lib/x.ts'], ['docs/x.md'], ['README.md'], ['CLAUDE.md'], ['docs/x.md', 'CLAUDE.md'], ['some-new-top-level-dir/x.txt'], []]) {
      expect(names(files), JSON.stringify(files)).toContain('Typecheck + Vitest')
    }
    expect(names(['docs/moved.md'].map((f) => ({ filename: f, previous_filename: 'lib/old.ts' })) as never)).toContain('Typecheck + Vitest')
  })

  it('the obligation no longer depends on the docs-only rule at all (it moved into the workflow)', () => {
    const typecheck = EXPECTED_CHECKS.find((c: { name: string }) => c.name === 'Typecheck + Vitest')
    expect(typecheck).toMatchObject({ when: 'always', skipsDocsOnly: true })
  })

  it('path-obliged registrations are untouched: replay still follows migrations, and not docs', () => {
    expect(names(['supabase/migrations/20261006000000_x.sql'])).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms']))
    expect(names(['lib/x.ts'])).not.toContain('Replay from zero')
    expect(names(['docs/x.md'])).not.toContain('SQL arms')
  })

  it('a rename counts under BOTH names for path obligations', () => {
    const moved = [{ filename: 'docs/m.md', previous_filename: 'supabase/migrations/20261006000000_x.sql' }]
    expect(names(moved as never)).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms', 'Typecheck + Vitest']))
  })

  it('supabase/tests/** obliges the replay that runs pgTAP, in BOTH registrations', () => {
    expect(names(['supabase/tests/rls.test.sql'])).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms']))
  })

  it('docs/audits/** obliges the replay jobs (SQL arms read ci-catalog.json), in BOTH registrations', () => {
    const catalog = ['docs/audits/2026-09-16-grant-drift/ci-catalog.json']
    expect(names(catalog)).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms']))
    // and the catalog is code to the suite (isDocsOnly says so; the workflow runs it)
    expect(names(catalog)).toContain('Typecheck + Vitest')
    // The replay jobs are path-obliged on the whole directory — the matcher only
    // knows `dir/**` globs — so they are owed (and the workflow triggers on) a
    // markdown-only audit note too.
    expect(names(['docs/audits/x/README.md'])).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms']))
    // other docs/ files owe no replay
    expect(names(['docs/x.json'])).toEqual(['Static guards', 'Typecheck + Vitest', ...PIPELINE])
  })

  it('docs/runbooks/*.sql obliges the replay jobs (a SQL arm runs the restore file), in BOTH registrations', () => {
    const restore = ['docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql']
    expect(names(restore)).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms']))
    // and it is code to the suite, so Vitest runs too (isDocsOnly)
    expect(names(restore)).toContain('Typecheck + Vitest')
    // the glob is single-directory and .sql only: a markdown runbook or a nested path owes no replay
    expect(names(['docs/runbooks/waf.md'])).toEqual(['Static guards', 'Typecheck + Vitest', ...PIPELINE])
    expect(names(['docs/runbooks/sub/x.sql'])).not.toContain('Replay from zero')
  })

  it('an UNKNOWN `when` is obliged (fail closed), not silently skipped', () => {
    const real = EXPECTED_CHECKS.length
    EXPECTED_CHECKS.push({ name: 'Fixture', workflow: '.github/workflows/x.yml', when: 'sometimes' })
    try {
      expect(names(['docs/x.md'])).toContain('Fixture')
    } finally {
      EXPECTED_CHECKS.length = real
    }
  })
})

describe('verdictFor — a status that never reported blocks, and says how to get it', () => {
  const green = (n: string) => ({ name: n, bucket: 'pass' })
  const obliged = expectedFor(['docs/x.md'])
  const allGreen = [green('Static guards'), green('Typecheck + Vitest'), ...PIPELINE.map(green)]

  it('is clean when every obliged check is green on a docs-only PR (Typecheck + Vitest included)', () => {
    expect(verdictFor(obliged, allGreen)).toEqual([])
  })

  it('blocks a PR with no statuses, naming the transitional remedy', () => {
    const reasons = verdictFor(obliged, [green('Static guards'), green('Typecheck + Vitest')])
    expect(reasons).toHaveLength(PIPELINE.length)
    expect(reasons.join('\n')).toMatch(/expected status "Test integrity" never reported/)
    expect(reasons.join('\n')).toMatch(/add and remove a label/)
  })

  it('blocks a pending / failed status the same way a check run would', () => {
    const rest = [green('Static guards'), green('Typecheck + Vitest')]
    expect(verdictFor(obliged, [...rest, { name: 'Test integrity', bucket: 'pending', state: 'PENDING' }, green('Hard-stop scan')]).join()).toMatch(/"Test integrity" ended in state 'PENDING'/)
    expect(verdictFor(obliged, [...rest, { name: 'Hard-stop scan', bucket: 'fail' }, green('Test integrity')]).join()).toMatch(/"Hard-stop scan" failed/)
  })

  it('a SKIPPED Typecheck + Vitest is a finding on a docs-only PR too — the job reports success now, so a skip is a draft-era leftover', () => {
    const skipped = { name: 'Typecheck + Vitest', bucket: 'skipping', state: 'SKIPPED' }
    const base = [green('Static guards'), ...PIPELINE.map(green), skipped]
    for (const files of [['docs/x.md'], ['lib/x.ts']]) {
      expect(verdictFor(expectedFor(files), base).join(), JSON.stringify(files)).toMatch(/"Typecheck \+ Vitest" ended in state 'SKIPPED'/)
    }
  })

  it('a docs-only PR\'s fast green Typecheck + Vitest satisfies the obligation; a missing one does not', () => {
    expect(verdictFor(expectedFor(['docs/x.md']), allGreen)).toEqual([])
    const missing = verdictFor(expectedFor(['docs/x.md']), allGreen.filter((c) => c.name !== 'Typecheck + Vitest'))
    expect(missing.join()).toMatch(/expected check "Typecheck \+ Vitest" never reported, but it is obliged on every PR/)
  })
})

// ── 3. the CLI the workflow runs ────────────────────────────────────────────

function cli(rows: unknown[], expectCount: number | string | null = rows.length, raw?: string) {
  const args = ['scripts/ci-docs-only.mjs']
  if (expectCount !== null) args.push('--expect-count', String(expectCount))
  const r = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    input: raw ?? rows.map((x) => JSON.stringify(x)).join('\n'),
  })
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
}

describe('scripts/ci-docs-only.mjs — what checks.yml runs', () => {
  const file = (filename: string, previous_filename: string | null = null) => ({ filename, previous_filename })

  it('exits 0 for a docs-only PR and 1 for a code PR — the same answers as isDocsOnly', () => {
    for (const files of [
      [file('docs/x.md')],
      [file('README.md'), file('docs/y.html')],
      [file('CLAUDE.md')],
      [file('docs/x.md'), file('app/a.ts')],
      [file('docs/moved.md', 'lib/old.ts')],
      [file('docs/b.md', 'docs/a.md')],
      [file('x.markdown')],
      [file('docs/audits/x/README.md')],
      [file('docs/audits/2026-09-16-grant-drift/ci-catalog.json')],
    ]) {
      const want = isDocsOnly(files)
      const r = cli(files)
      expect(r.code, JSON.stringify(files)).toBe(want ? 0 : 1)
      expect(r.out).toMatch(want ? /^docs-only/ : /^code/)
    }
  })

  it('names the file that makes it code, including a rename source', () => {
    expect(cli([file('docs/moved.md', 'lib/old.ts')]).out).toContain('renamed from "lib/old.ts"')
    expect(cli([file('docs/a.md'), file('package.json')]).out).toContain('"package.json"')
  })

  it('an EMPTY list is never docs-only (exit 1), even when the count agrees', () => {
    const r = cli([], 0)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/empty diff is never docs-only/)
  })

  it('a TRUNCATED list is never docs-only: fewer entries than the PR changed', () => {
    const r = cli([file('docs/a.md')], 3000)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/1 entries but the PR changed 3000/)
  })

  it('a list LONGER than the count is refused too — the count and the list must agree', () => {
    expect(cli([file('docs/a.md'), file('docs/b.md')], 1).code).toBe(1)
  })

  it.each([
    ['--expect-count missing', null],
    ['--expect-count not a number', 'many'],
    ['--expect-count empty (the payload had no changed_files)', ''],
    ['--expect-count negative', '-1'],
  ])('usage error (exit 2, which the workflow reads as "run the suite"): %s', (_n, count) => {
    expect(cli([file('docs/a.md')], count as never).code).toBe(2)
  })

  it('unparseable or malformed input is exit 2, never docs-only', () => {
    expect(cli([], 1, 'not json').code).toBe(2)
    expect(cli([], 1, '{"nothing":"here"}').code).toBe(2)
    expect(cli([], 1, '{"filename":""}').code).toBe(2)
    expect(cli([], 1, '["docs/x.md"]').code).toBe(2)
  })

  it('a malformed row anywhere poisons the whole answer', () => {
    expect(cli([], 2, '{"filename":"docs/a.md"}\ngarbage').code).toBe(2)
  })

  it('reads `--expect-count=N` too', () => {
    const r = spawnSync(process.execPath, ['scripts/ci-docs-only.mjs', '--expect-count=1'], {
      encoding: 'utf8',
      input: JSON.stringify(file('docs/a.md')),
    })
    expect(r.status).toBe(0)
  })
})

// ── 4. the guard directions ─────────────────────────────────────────────────

const wfDir = '.github/workflows'
const WF = `${wfDir}/x.yml`
const files = (body: string) => new Map([[WF, body]])
const noPaths = 'on:\n  pull_request:\njobs:\n  a:\n    name: A\n    runs-on: ubuntu-latest\n'
const withPaths = "on:\n  pull_request:\n    paths:\n      - 'a/**'\njobs:\n  a:\n    name: A\n    runs-on: ubuntu-latest\n"

describe('registrationShapeProblems', () => {
  const ok = (extra: object) => registrationShapeProblems({ name: 'A', workflow: WF, ...extra })

  it('accepts exactly one of paths / always, and skipsDocsOnly only on always', () => {
    expect(ok({ paths: ['a/**'] })).toEqual([])
    expect(ok({ when: 'always' })).toEqual([])
    expect(ok({ when: 'always', reportedBy: 'status' })).toEqual([])
    expect(ok({ when: 'always', skipsDocsOnly: true })).toEqual([])
  })
  it('refuses skipsDocsOnly anywhere else, or with a value other than true', () => {
    expect(ok({ paths: ['a/**'], skipsDocsOnly: true }).join()).toMatch(/skipsDocsOnly: true.*only together with/)
    expect(ok({ when: 'always', skipsDocsOnly: false }).join()).toMatch(/skipsDocsOnly: false/)
    expect(ok({ when: 'always', skipsDocsOnly: 'yes' }).join()).toMatch(/skipsDocsOnly: "yes"/)
  })
  it('the removed not-docs-only kind is now a finding', () => {
    expect(ok({ when: 'not-docs-only' }).join()).toMatch(/recognised values are 'always' and 'review-check'.*removed 2026-10-07/)
  })
  it('refuses a registration that obliges nothing', () => {
    expect(ok({ paths: [] }).join()).toMatch(/obliged on NO PR/)
    expect(ok({}).join()).toMatch(/obliged on NO PR/)
  })
  it('refuses when AND paths (the paths would be dead)', () => {
    expect(ok({ when: 'always', paths: ['a/**'] }).join()).toMatch(/both/)
  })
  it('refuses an unknown when, and an unknown reportedBy', () => {
    expect(ok({ when: 'alwys' }).join()).toMatch(/recognised values are 'always' and 'review-check'/)
    expect(ok({ paths: ['a/**'], reportedBy: 'check' }).join()).toMatch(/only recognised value is 'status'/)
  })
})

// Pipeline revision Phase 3b (2026-10-29): the third pipeline-guards status is obliged only while ci.review_check is on.
describe('Cross-model review — when: review-check', () => {
  it('accepts review-check only on the Cross-model review status', () => {
    const rc = (extra: object) => registrationShapeProblems({ workflow: WF, when: 'review-check', ...extra })
    expect(rc({ name: 'Cross-model review', reportedBy: 'status' })).toEqual([])
    expect(rc({ name: 'Cross-model review' }).join()).toMatch(/only the commit status "Cross-model review"/)
    expect(rc({ name: 'Hard-stop scan', reportedBy: 'status' }).join()).toMatch(/obliged on NO PR while ci.review_check is off/)
  })
  it('is registered against pipeline-guards.yml as a status', () => {
    expect(EXPECTED_CHECKS.find((c) => c.name === 'Cross-model review')).toEqual({
      name: 'Cross-model review', workflow: '.github/workflows/pipeline-guards.yml', when: 'review-check', reportedBy: 'status',
    })
  })
  it('REVIEW_CHECK mirrors .claude/pipeline.yml ci.review_check (absent = false)', () => {
    const yml = readFileSync('.claude/pipeline.yml', 'utf8')
    const policy = parseReviewCheck(yml)
    expect(policy, 'no readable ci.review_check in .claude/pipeline.yml').not.toBeNull()
    expect(REVIEW_CHECK).toBe(policy)
  })
  it('is obliged on every PR exactly when REVIEW_CHECK is on', () => {
    for (const changed of [['app/page.tsx'], ['README.md'], ['supabase/migrations/20261029000000_x.sql']]) {
      expect(expectedFor(changed).some((c) => c.name === 'Cross-model review')).toBe(REVIEW_CHECK)
    }
  })
})

describe('Direction 7 — always workflows must NOT be path-filtered', () => {
  it('is clean for a registration `always` against a workflow with no paths filter', () => {
    expect(pathDriftProblems([{ name: 'A', workflow: WF, when: 'always' }], files(noPaths), [])).toEqual([])
  })

  it('🚨 a path filter creeping back onto an always-obliged workflow is a finding — the forever-blocked-PR shape', () => {
    const p = pathDriftProblems([{ name: 'A', workflow: WF, when: 'always' }], files(withPaths), [])
    expect(p).toHaveLength(1)
    expect(p[0]).toMatch(/when: 'always'.*pull_request\.paths.*`a\/\*\*`/)
    expect(p[0]).toMatch(/blocks that PR forever/)
  })

  it('a paths registration against a workflow with NO filter still reports (the original direction)', () => {
    const p = pathDriftProblems([{ name: 'A', workflow: WF, paths: ['a/**'] }], files(noPaths), [])
    expect(p.join()).toMatch(/workflow runs on every PR but the registry only obliges the listed paths/)
  })

  it('a push.paths on an always-obliged workflow is a free-standing cost lever and is not read', () => {
    const body = "on:\n  push:\n    paths:\n      - 'z/**'\n  pull_request:\njobs:\n  a:\n    name: A\n"
    expect(pathDriftProblems([{ name: 'A', workflow: WF, when: 'always' }], files(body), [])).toEqual([])
  })

  it('a malformed registration is reported and the workflow is not consulted', () => {
    expect(pathDriftProblems([{ name: 'A', workflow: WF, paths: [] }], files(noPaths), []).join()).toMatch(/obliged on NO PR/)
  })

  it('still refuses a trigger shape the reader does not know, for an always registration too', () => {
    const body = "on:\n  pull_request:\n    paths: ['a/**']\njobs:\n"
    expect(pathDriftProblems([{ name: 'A', workflow: WF, when: 'always' }], files(body), []).join()).toMatch(/cannot read/)
  })
})

describe('Direction 2 — a status registration is not looked up as a job', () => {
  const STATUS = { name: 'Test integrity', workflow: WF, when: 'always', reportedBy: 'status' }
  const posts = 'on:\n  pull_request_target:\njobs:\n  guards:\n    name: pipeline-guards\n    steps:\n      - run: |\n          for ctx in "Test integrity" "Hard-stop scan"; do :; done\n'

  it('resolves against the quoted context in the workflow text, with no job of that name', () => {
    expect(orphanedRegistrations([STATUS], files(posts))).toEqual([])
  })
  it('the SAME name as a job registration would be orphaned — the control', () => {
    expect(orphanedRegistrations([{ name: 'Test integrity', workflow: WF, when: 'always' }], files(posts)).join()).toMatch(/no job with `name: Test integrity`/)
  })
  it('flags a context that was renamed in the workflow', () => {
    const renamed = posts.replace('"Test integrity"', '"Test-integrity"')
    expect(orphanedRegistrations([STATUS], files(renamed)).join()).toMatch(/never mentions the quoted context "Test integrity"/)
  })
  it('still flags a status registered against a workflow that does not exist', () => {
    expect(orphanedRegistrations([STATUS], new Map()).join()).toMatch(/does not exist/)
  })
})

describe('Direction 8 — a skipsDocsOnly workflow routes through the one classifier', () => {
  const REG = [{ name: 'Suite', workflow: WF, when: 'always', skipsDocsOnly: true }]
  const GATE = "steps.decide.outputs.run != 'false'"
  const GOOD =
    'on:\n  pull_request:\njobs:\n  suite:\n    name: Suite\n    steps:\n' +
    '      - uses: actions/checkout@v4\n        with:\n          path: .base-classifier\n' +
    '      - id: decide\n        run: |\n          gh api x | node .base-classifier/scripts/ci-docs-only.mjs --expect-count 1\n' +
    `      - run: npm ci\n        if: ${GATE}\n` +
    `      - name: tests\n        if: \${{ ${GATE} && !cancelled() }}\n        run: npm test\n` +
    '  tripwire:\n    needs: suite\n    uses: ./x.yml\n'

  it('is clean when the workflow runs the CLI and gates every later step on the decide step', () => {
    expect(docsOnlySkipProblems(REG, files(GOOD))).toEqual([])
  })
  it('flags a workflow that re-implements the rule in shell instead (a copy that will drift)', () => {
    const copy = GOOD.replace('node .base-classifier/scripts/ci-docs-only.mjs --expect-count 1', "grep -qv '^docs/'")
    expect(docsOnlySkipProblems(REG, files(copy)).join()).toMatch(/never runs scripts\/ci-docs-only\.mjs/)
  })
  it('a COMMENT naming the script does not satisfy it', () => {
    const commented = GOOD.replace('gh api x | node .base-classifier/scripts/ci-docs-only.mjs --expect-count 1', 'true').replace('on:', '# runs scripts/ci-docs-only.mjs\non:')
    expect(docsOnlySkipProblems(REG, files(commented)).join()).toMatch(/never runs scripts\/ci-docs-only\.mjs/)
  })
  it('flags a step added AFTER the decide step that is not gated — a hole in the middle of the skip', () => {
    const p = docsOnlySkipProblems(REG, files(GOOD.replace('  tripwire:', '      - run: npm run extra\n  tripwire:')))
    expect(p).toHaveLength(1)
    expect(p[0]).toContain("not gated on `steps.decide.outputs.run != 'false'`")
  })
  it('flags the one step whose gate was dropped, and only that step', () => {
    const p = docsOnlySkipProblems(REG, files(GOOD.replace(`      - run: npm ci\n        if: ${GATE}\n`, '      - run: npm ci\n')))
    expect(p).toHaveLength(1)
    expect(p[0]).toContain(`${WF}:`)
  })
  it("flags `== 'true'`: an output the decide step never wrote would skip the suite into a green job", () => {
    const p = docsOnlySkipProblems(REG, files(GOOD.replace(`if: ${GATE}`, "if: steps.decide.outputs.run == 'true'")))
    expect(p.join()).toMatch(/SKIP the suite into a green job/)
  })
  it('flags a workflow with no gate at all', () => {
    expect(docsOnlySkipProblems(REG, files(GOOD.split(GATE).join('true'))).join()).toMatch(/no step in .* reads/)
  })
  it('flags a gate on a step id nothing defines (a renamed id leaves the skip dead)', () => {
    expect(docsOnlySkipProblems(REG, files(GOOD.replace('- id: decide', '- id: classify'))).join()).toMatch(/no step has `id: decide`/)
  })
  it('ignores registrations without the flag', () => {
    expect(docsOnlySkipProblems([{ name: 'A', workflow: WF, when: 'always' }, { name: 'B', workflow: WF, paths: ['a/**'] }], files(noPaths))).toEqual([])
  })
})

// The one-line wiring in check-expected-checks.mjs, end to end on a bare temp dir
// (the same harness shape as expected-checks-matchers.test.ts). Pure wiring: every
// unit test above stays green if a `problems.push(...)` is deleted.
describe('check-expected-checks.mjs end to end — the new directions are wired', () => {
  function runGuard(workflows: Record<string, string>, expected: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), 'lint-checks-always-'))
    try {
      mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true })
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
      const repo = process.cwd()
      copyFileSync(join(repo, 'scripts/check-expected-checks.mjs'), join(dir, 'scripts/check-expected-checks.mjs'))
      copyFileSync(join(repo, 'scripts/lib/expected-checks-matchers.mjs'), join(dir, 'scripts/lib/expected-checks-matchers.mjs'))
      writeFileSync(
        join(dir, 'scripts/lib/expected-checks.mjs'),
        `export const EXPECTED_CHECKS = ${JSON.stringify(expected)}\n` +
          `export const ADVISORY_CHECKS = new Map()\nexport const NON_GATING_JOBS = new Map()\n`,
      )
      for (const [f, body] of Object.entries(workflows)) writeFileSync(join(dir, '.github/workflows', f), body)
      const r = spawnSync(process.execPath, ['scripts/check-expected-checks.mjs'], { cwd: dir, encoding: 'utf-8' })
      return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const ALWAYS = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml', when: 'always' }]
  const body = (on: string) => `${on}jobs:\n  guards:\n    name: Static guards\n    runs-on: ubuntu-latest\n`

  it('exits 0 for an always-obliged workflow with no path filter', () => {
    const r = runGuard({ 'static-guards.yml': body('on:\n  pull_request:\n') }, ALWAYS)
    expect(r.out).toContain('check-expected-checks: OK')
    expect(r.code).toBe(0)
  })

  it('Direction 7: fails when a path filter is put back on it', () => {
    const r = runGuard({ 'static-guards.yml': body("on:\n  pull_request:\n    paths:\n      - 'app/**'\n") }, ALWAYS)
    expect(r.code).toBe(1)
    expect(r.out).toContain("when: 'always'")
  })

  it('Direction 8: fails a skipsDocsOnly workflow that does not run the classifier', () => {
    const reg = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml', when: 'always', skipsDocsOnly: true }]
    const r = runGuard({ 'static-guards.yml': body('on:\n  pull_request:\n') }, reg)
    expect(r.code).toBe(1)
    expect(r.out).toContain('never runs scripts/ci-docs-only.mjs')
  })

  it('Direction 2: a status registration passes against the quoted context and needs no job of that name', () => {
    const reg = [
      ...ALWAYS,
      { name: 'Test integrity', workflow: '.github/workflows/pipeline-guards.yml', when: 'always', reportedBy: 'status' },
    ]
    const guards =
      'on:\n  pull_request_target:\njobs:\n  g:\n    name: pipeline-guards\n    steps:\n      - run: |\n          echo "Test integrity"\n'
    const unexcused = runGuard({ 'static-guards.yml': body('on:\n  pull_request:\n'), 'pipeline-guards.yml': guards }, reg)
    // Direction 5 still wants the producer job accounted for — the point of the exemption.
    expect(unexcused.code).toBe(1)
    expect(unexcused.out).toContain('job "pipeline-guards" is not registered')
    expect(unexcused.out).not.toContain('no job with `name: Test integrity`')
  })
})

// ── 5. the real repo ────────────────────────────────────────────────────────

const real = new Map(
  readdirSync(wfDir)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => [`${wfDir}/${f}`, readFileSync(`${wfDir}/${f}`, 'utf-8')] as [string, string]),
)

/** The text of one top-level job of the real checks.yml, comments included (from its `  key:` line to the comment run above the next job). */
function jobBlock(key: string): string {
  const body = real.get(`${wfDir}/checks.yml`)!
  const lines = body.split('\n')
  const jobsAt = lines.findIndex((l) => l === 'jobs:')
  const start = lines.findIndex((l, i) => i > jobsAt && l === `  ${key}:`)
  expect(start, `job ${key}`).toBeGreaterThan(-1)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[\w-]+:\s*$/.test(lines[i])) {
      end = i
      // the comment run right above the next job belongs to that job
      while (end > start + 1 && /^( {2}#.*|\s*)$/.test(lines[end - 1])) end--
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

/** Drop comment-only lines so a mention in a comment cannot satisfy (or trip) an assertion. */
function codeOf(text: string): string {
  return text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
}

/** The steps of a job block: each starts at a `      - ` line (6 spaces) and runs to the next. `name` is its `name:` or ''. */
function stepBlocks(job: string): Array<{ name: string; text: string }> {
  const lines = job.split('\n')
  const at = lines.findIndex((l) => l === '    steps:')
  expect(at, 'steps:').toBeGreaterThan(-1)
  const out: Array<{ name: string; text: string }> = []
  let cur: string[] | null = null
  const flush = () => {
    if (cur) {
      const text = cur.join('\n')
      out.push({ name: /^\s*(?:- )?name:\s*(.+?)\s*$/m.exec(text)?.[1] ?? '', text })
    }
  }
  for (const l of lines.slice(at + 1)) {
    if (/^ {6}- /.test(l)) {
      flush()
      cur = [l]
    } else if (cur) cur.push(l)
  }
  flush()
  return out
}

describe('REAL REPO — registrations and workflows agree', () => {
  const byName = (n: string) => EXPECTED_CHECKS.find((c: { name: string }) => c.name === n)

  it('the four branch-protection checks are registered with the obligation branch protection needs', () => {
    expect(byName('Static guards')).toMatchObject({ when: 'always' })
    expect(byName('Typecheck + Vitest')).toMatchObject({ when: 'always', skipsDocsOnly: true })
    expect(byName('Test integrity')).toMatchObject({ when: 'always', reportedBy: 'status', workflow: '.github/workflows/pipeline-guards.yml' })
    expect(byName('Hard-stop scan')).toMatchObject({ when: 'always', reportedBy: 'status', workflow: '.github/workflows/pipeline-guards.yml' })
  })

  it('every registration is well formed', () => {
    for (const c of EXPECTED_CHECKS) expect(registrationShapeProblems(c), c.name).toEqual([])
  })

  it('checks.yml and static-guards.yml have NO pull_request path filter, and pipeline-guards.yml none either', () => {
    expect(pathDriftProblems(EXPECTED_CHECKS, real, [])).toEqual([])
    for (const f of ['checks.yml', 'static-guards.yml', 'pipeline-guards.yml']) {
      const body = real.get(`${wfDir}/${f}`)!
      const parsed = parseTriggerPaths(body)
      expect(parsed.ok, f).toBe(true)
      expect((parsed as { triggers?: { pull_request?: string[] } }).triggers?.pull_request, f).toBeUndefined()
    }
  })

  it('checks.yml runs the shared classifier and gates every later step on its output', () => {
    expect(docsOnlySkipProblems(EXPECTED_CHECKS, real)).toEqual([])
  })

  it('MUTATIONS of the real checks.yml: each way of breaking the skip is caught by Direction 8', () => {
    const body = real.get(`${wfDir}/checks.yml`)!
    const run = (b: string) => docsOnlySkipProblems(EXPECTED_CHECKS, new Map([[`${wfDir}/checks.yml`, b]])).join('\n')
    // un-gate the Vitest step
    const vitest = body.replace(
      "if: ${{ matrix.part == 'unit' && steps.decide.outputs.run != 'false' && !cancelled() }}\n        #\n        # --shard=N/4",
      "if: ${{ matrix.part == 'unit' && !cancelled() }}\n        #\n        # --shard=N/4",
    )
    expect(vitest).not.toBe(body)
    expect(run(vitest)).toMatch(/not gated on/)
    // fail the wrong way round: skip unless the output is positively 'true'
    const wrong = body.split("steps.decide.outputs.run != 'false'").join("steps.decide.outputs.run == 'true'")
    expect(run(wrong)).toMatch(/SKIP the suite into a green job/)
    // run the classifier from somewhere that is not the shared script
    expect(run(body.replace('ci-docs-only.mjs --expect-count', 'my-copy.mjs --expect-count'))).toMatch(/never runs scripts\/ci-docs-only\.mjs/)
  })

  it('checks.yml has exactly three jobs — the unit legs, the aggregator and the tripwire — and no separate decide job', () => {
    const { jobs } = parseWorkflowJobs(real.get(`${wfDir}/checks.yml`)!)
    expect(jobs.map((j: { key: string }) => j.key)).toEqual(['unit', 'checks', 'tripwire'])
    expect([...NON_GATING_JOBS.keys()].filter((k) => k.startsWith('checks.yml:'))).toEqual([
      'checks.yml:tripwire',
      'checks.yml:${{ matrix.check }}',
    ])
  })

  it('the decide-owning unit job skips drafts, has no needs, and carries pull-requests: read for the file list', () => {
    const unit = jobBlock('unit')
    expect(unit).toMatch(/github\.event_name == 'pull_request' && !github\.event\.pull_request\.draft/)
    expect(unit).toMatch(/pull-requests: read/)
    expect(unit).toMatch(/- id: decide/)
    expect(unit).not.toMatch(/^\s{4}needs:/m)
    // issues: write belongs to the aggregator (it owns the clear step); the shards only READ the open issue
    expect(codeOf(unit)).toMatch(/issues: read/)
    expect(codeOf(unit)).not.toMatch(/issues: write/)
    // the cap is per leg, from the matrix (checked in the leg test below)
    expect(unit).toMatch(/timeout-minutes: \$\{\{ matrix\.timeout \}\}\n/)
  })

  it('the aggregator needs the shards, uses always() (never !cancelled()), runs hosted, and checks out', () => {
    const agg = jobBlock('checks')
    expect(agg).toMatch(/^    name: Typecheck \+ Vitest$/m)
    expect(agg).toMatch(/^    needs: unit$/m)
    expect(agg).toMatch(/if: >-\n\s+\$\{\{ always\(\) && \(github\.event_name == 'schedule' \|\|/)
    expect(agg).toMatch(/github\.event_name == 'pull_request' && !github\.event\.pull_request\.draft/)
    // always(): the required check must report (red for a failed, timed-out or cancelled shard) rather than be skipped;
    // the tripwire's !cancelled() keeps a superseded nightly from filing a false broken-main issue
    expect(codeOf(agg)).not.toMatch(/!cancelled\(\)/)
    expect(codeOf(jobBlock('tripwire'))).toMatch(/^ {4}if: failure\(\) && !cancelled\(\) && github\.event_name == 'schedule'$/m)
    expect(agg).toMatch(/^    runs-on: ubuntu-latest$/m)
    expect(agg).toMatch(/^    timeout-minutes: 5$/m)
    expect(agg).toMatch(/uses: actions\/checkout@v4\n\s+with:\n\s+persist-credentials: false/)
    expect(agg).toMatch(/SHARDS: \$\{\{ needs\.unit\.result \}\}/)
    expect(agg).toMatch(/test "\$SHARDS" = success/)
    expect(agg).toMatch(/actions: read/)
    expect(agg).toMatch(/issues: write/)
  })

  /** The matrix legs of the `unit` job: every `- ` entry under `include:`, as key/value text. */
  function matrixLegs(unit: string): Array<Record<string, string>> {
    const lines = unit.split('\n')
    const at = lines.findIndex((l) => l === '        include:')
    expect(at, 'matrix include:').toBeGreaterThan(-1)
    const legs: Array<Record<string, string>> = []
    for (const l of lines.slice(at + 1)) {
      if (!/^ {10}/.test(l)) break
      const m = /^ {10}(- |  )(\w+): (.+?)\s*$/.exec(l)
      expect(m, l).not.toBeNull()
      if (m![1] === '- ') legs.push({})
      legs[legs.length - 1][m![2]] = m![3]
    }
    return legs
  }

  it('the shard count agrees in all four places: the matrix names and shard values, --shards and --shard=', () => {
    const unit = jobBlock('unit')
    expect(unit).toMatch(/^    name: \$\{\{ matrix\.check \}\}$/m)
    const legs = matrixLegs(unit)
    const vitest = legs.filter((x) => x.part === 'unit')
    const n = vitest.length
    expect(n).toBeGreaterThan(0)
    expect(vitest.map((x) => Number(x.shard))).toEqual(Array.from({ length: n }, (_, i) => i + 1))
    expect(vitest.map((x) => x.check)).toEqual(vitest.map((x) => `Vitest (shard ${x.shard}/${n})`))
    expect(unit).toContain(`--shard=\${{ matrix.shard }}/${n}`)
    expect(jobBlock('checks')).toMatch(new RegExp(`ci-unit-shards-ran\\.mjs --shards ${n}\\b`))
    expect(unit).toMatch(/fail-fast: false/)
    // the NON_GATING entry's key is the job's name expression
    expect(NON_GATING_JOBS.has('checks.yml:${{ matrix.check }}')).toBe(true)
  })

  it('the matrix has exactly one tsc + lints leg and the Vitest shards; every leg has its own cap; the typecheck leg is the lower one', () => {
    const legs = matrixLegs(jobBlock('unit'))
    expect(legs.map((x) => x.check)).toEqual(['Typecheck + lints', 'Vitest (shard 1/4)', 'Vitest (shard 2/4)', 'Vitest (shard 3/4)', 'Vitest (shard 4/4)'])
    expect(legs.map((x) => x.part)).toEqual(['lints', 'unit', 'unit', 'unit', 'unit'])
    for (const x of legs) expect(Number(x.timeout), x.check).toBeGreaterThan(0)
    expect(legs.find((x) => x.part === 'lints')!.shard).toBeUndefined()
    expect(Number(legs[0].timeout)).toBeLessThan(Number(legs[1].timeout))
  })

  it('tsc and every lint step are lints-leg-only; Run unit tests is Vitest-legs-only; every step after decide keeps the decide gate', () => {
    const steps = stepBlocks(jobBlock('unit'))
    const names = ['tsc --noEmit', 'react-hooks lint', 'datetime-join lint', 'native-confirm guard', 'bare-act guard', 'use-server exports guard', 'e2e fixture guard', 'raw error text guard (client)', 'raw database error guard (server actions)', 'EWDS drift guard (no growth)', 'safe-refresh guard', 'signed-out-catch guard', 'action-authz guard', 'push-revalidate guard', 'page-cover-keys guard', 'status-write call-sites guard', 'TS 5.9 parity sample (temporary)', 'Unit plan (shadow)', 'Upload the unit plan (shadow)']
    for (const n of names) {
      const st = steps.find((x) => x.name === n)
      expect(st, n).toBeDefined()
      expect(codeOf(st!.text), n).toMatch(/if: (\$\{\{ )?matrix\.part == 'lints' && steps\.decide\.outputs\.run != 'false'/)
    }
    const tests = steps.find((x) => x.name === 'Run unit tests')!
    expect(tests).toBeDefined()
    expect(codeOf(tests.text)).toMatch(/if: \$\{\{ matrix\.part == 'unit' && steps\.decide\.outputs\.run != 'false' && !cancelled\(\) \}\}/)
    expect(codeOf(tests.text)).toMatch(/run: npm run test:run -- --maxWorkers=100% --shard=/)
    // nothing else is leg-gated
    const gated = steps.filter((x) => /matrix\.part ==/.test(codeOf(x.text))).map((x) => x.name)
    expect(gated.sort()).toEqual([...names, 'Run unit tests', 'Record the unit step outcome (shadow)', 'Upload the unit results (shadow)'].sort())
  })

  // The affected-unit SHADOW (stage 1) must never gate or slow what proves `unit`: a shadow step without continue-on-error would turn a
  // planner crash or an artifact-service outage into a red required leg on every PR push.
  it('the affected-unit shadow steps are non-gating: continue-on-error, capped, PR-only, and named by nothing that proves unit', () => {
    const steps = stepBlocks(jobBlock('unit'))
    const shadow = ['Unit plan (shadow)', 'Upload the unit plan (shadow)', 'Record the unit step outcome (shadow)', 'Upload the unit results (shadow)']
    for (const n of shadow) {
      const code = codeOf(steps.find((x) => x.name === n)!.text)
      expect(code, n).toMatch(/continue-on-error: true/)
      expect(code, n).toMatch(/timeout-minutes: \d+/)
      expect(code, n).toMatch(/github\.event_name == 'pull_request'/)
      expect(code, n).toMatch(/steps\.decide\.outputs\.run != 'false'/)
    }
    // the proof anchors, the aggregator and the pipeline config never mention a shadow step or artifact
    const checks = codeOf(jobBlock('checks'))
    expect(checks).not.toMatch(/shadow|unit-plan|unit-results/)
    expect(readFileSync('.claude/pipeline.yml', 'utf8')).not.toMatch(/shadow|unit-plan|unit-results/)
    // the shard command differs from before only by the PR-only reporter variable
    const tests = codeOf(steps.find((x) => x.name === 'Run unit tests')!.text)
    expect(tests).toMatch(/SHADOW_ARGS: \$\{\{ github\.event_name == 'pull_request' && format\(.*\) \|\| '' \}\}/)
    expect(tests).toMatch(/run: npm run test:run -- --maxWorkers=100% --shard=\$\{\{ matrix\.shard \}\}\/4 \$SHADOW_ARGS\n/)
    expect(tests).toContain('--reporter=default --reporter=github-actions --reporter=json')
  })

  it('the aggregator carries the CI proofs: a fail-closed probe over every attempt, two anchor steps gated on it, and a clear step gated on both', () => {
    const agg = jobBlock('checks')
    const steps = stepBlocks(agg)
    const probe = steps.find((x) => x.text.includes('id: proof'))!
    expect(probe).toBeDefined()
    expect(probe.text).toMatch(/continue-on-error: true/)
    expect(probe.text).toMatch(/gh api --paginate "repos\/\$REPO\/actions\/runs\/\$RUN_ID\/jobs\?filter=all" --jq '\.jobs\[\] \| tojson'/)
    expect(probe.text).toMatch(/node scripts\/ci-unit-shards-ran\.mjs --shards \d+ --attempt "\$GITHUB_RUN_ATTEMPT"/)
    const anchor = steps.find((x) => x.name === 'Every shard ran its unit tests')!
    expect(anchor).toBeDefined()
    expect(codeOf(anchor.text)).toMatch(/if: steps\.proof\.outputs\.proven == 'true'/)
    const tsc = steps.find((x) => x.name === 'Typecheck ran tsc --noEmit')!
    expect(tsc).toBeDefined()
    expect(codeOf(tsc.text)).toMatch(/if: steps\.proof\.outputs\.typecheck_proven == 'true'/)
    // the probe output is NOT called `run` — Direction 8 greps `steps.X.outputs.run == 'true'`
    expect(codeOf(agg)).not.toMatch(/steps\.proof\.outputs\.run/)
  })

  it('the base classifier is checked out into its own path, sparse, before the PR checkout', () => {
    const body = real.get(`${wfDir}/checks.yml`)!
    const base = body.indexOf('path: .base-classifier')
    const pr = body.indexOf('      - uses: actions/checkout@v4\n        if: steps.decide.outputs.run')
    expect(base).toBeGreaterThan(-1)
    expect(pr).toBeGreaterThan(base)
    expect(body).toMatch(/ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/)
    expect(body).toMatch(/scripts\/ci-docs-only\.mjs\n\s+scripts\/lib\/expected-checks\.mjs/)
  })

  it('only TWO places write run=false (positive docs-only, quiet nightly); the not-docs-only else branch writes run=true', () => {
    const body = real.get(`${wfDir}/checks.yml`)!
    expect(body.match(/echo 'run=false'/g)).toHaveLength(2)
    expect(body).toMatch(/is not \(provably\) docs-only — running the suite\."\n\s+echo 'run=true' >> "\$GITHUB_OUTPUT"/)
    expect(body).toMatch(/is docs-only — typecheck, lint and tests skipped\.[^\n]*\n\s+echo 'run=false'/)
  })

  it('the broken-main issue is cleared only when the suite provably ran — and by the aggregator, not a shard', () => {
    const body = real.get(`${wfDir}/checks.yml`)!
    expect(body).toMatch(
      /if: success\(\) && github\.event_name == 'schedule' && steps\.proof\.outputs\.proven == 'true' && steps\.proof\.outputs\.typecheck_proven == 'true'\n/,
    )
    expect(jobBlock('checks')).toContain('uses: ./.github/actions/clear-broken-main')
    expect(jobBlock('unit')).not.toContain('uses: ./.github/actions/clear-broken-main')
  })

  it('every registration resolves (job name, or quoted status context) in its real workflow', () => {
    expect(orphanedRegistrations(EXPECTED_CHECKS, real)).toEqual([])
  })

  it('pipeline-guards.yml is registered (not KNOWN_NON_GATES) and its only job is accounted for as the producer', () => {
    expect(KNOWN_NON_GATES.has('pipeline-guards.yml')).toBe(false)
    expect(NON_GATING_JOBS.has('pipeline-guards.yml:pipeline-guards')).toBe(true)
    const registered = new Set(EXPECTED_CHECKS.map((c: { workflow: string }) => c.workflow))
    expect(unregisteredWorkflows(real, registered, KNOWN_NON_GATES)).toEqual([])
    expect(unregisteredJobs(real, EXPECTED_CHECKS, new Map(), KNOWN_NON_GATES, NON_GATING_JOBS)).toEqual([])
  })

  it('Replay from zero and SQL arms list the SAME paths, and both include supabase/tests/**', () => {
    const a = byName('Replay from zero')!.paths ?? []
    const b = byName('SQL arms')!.paths ?? []
    expect([...a].sort()).toEqual([...b].sort())
    expect(a).toContain('supabase/tests/**')
  })

  it('the migration-replay tripwire uses !cancelled(), never always(), so a superseded run files no false broken-main issue', () => {
    const body = real.get(`${wfDir}/migration-replay.yml`)!
    const job = (key: string) => {
      const at = body.indexOf(`\n  ${key}:\n`)
      expect(at, key).toBeGreaterThan(-1)
      const rest = body.slice(at + 1)
      const next = rest.slice(rest.indexOf('\n') + 1).search(/^ {2}\S/m)
      return next === -1 ? rest : rest.slice(0, rest.indexOf('\n') + 1 + next)
    }
    const tripwire = codeOf(job('tripwire'))
    expect(tripwire).toMatch(/if: >-\n\s+!cancelled\(\) && github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main'/)
    expect(tripwire).not.toMatch(/always\(\)/)
    expect(tripwire).toMatch(/needs\.replay\.result == 'failure' \|\| needs\.sql-arms\.result == 'failure'/)
  })

  it('migration-replay.yml actually runs pgTAP after the replay, and triggers on supabase/tests/**', () => {
    const body = real.get(`${wfDir}/migration-replay.yml`)!
    expect(body).toMatch(/- name: pgTAP \(supabase test db\)\n\s+run: supabase test db/)
    // Compare the RUN lines (the names also appear in comments higher up).
    const at = (needle: string) => body.indexOf(needle)
    expect(at('          supabase db reset\n')).toBeGreaterThan(-1)
    expect(at('          supabase db reset\n')).toBeLessThan(at('run: supabase test db'))
    expect(at('run: node scripts/check-relation-grants.mjs --docker\n')).toBeLessThan(at('run: supabase test db'))
    expect(body).toContain("- 'supabase/tests/**'")
  })
})

// ── 6. the decide step itself, executed ─────────────────────────────────────
//
// Everything above reads the workflow as TEXT. This runs the real `run:` block of the
// `decide` step under bash with a fake `gh` (and `date`, which is GNU-only in the
// block) and the REAL classifier copied to `.base-classifier/` — so the fail-open
// rules are exercised, not just grepped for: a missing classifier, an API error and
// a malformed list must all answer run=true; only a complete all-docs list answers
// run=false.

function decideScript(): string {
  const lines = readFileSync(`${wfDir}/checks.yml`, 'utf-8').split('\n')
  const at = lines.findIndex((l) => l.trim() === '- id: decide')
  expect(at, 'the decide step').toBeGreaterThan(-1)
  const runAt = lines.findIndex((l, i) => i > at && /^\s{8}run: \|\s*$/.test(l))
  expect(runAt).toBeGreaterThan(at)
  const out: string[] = []
  for (let i = runAt + 1; i < lines.length; i++) {
    if (lines[i].trim() !== '' && !lines[i].startsWith(' '.repeat(10))) break
    out.push(lines[i].slice(10))
  }
  return out.join('\n')
}

describe('the decide step, executed under bash', () => {
  const script = decideScript()

  function decide(opts: {
    event: 'pull_request' | 'schedule' | 'workflow_dispatch'
    rows?: string[] // JSON lines the fake `gh api pulls/N/files` prints
    changed?: number | string
    ghFails?: boolean
    commits?: string // what the fake `gh api commits` prints (the jq length)
    issues?: string // what the fake `gh api issues?labels=broken-main:checks` prints (open tripwire issues, the jq length)
    classifier?: boolean // is there a base copy of ci-docs-only.mjs?
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'decide-step-'))
    try {
      const bin = join(dir, 'bin')
      mkdirSync(bin)
      const repo = process.cwd()
      if (opts.classifier !== false) {
        mkdirSync(join(dir, '.base-classifier/scripts/lib'), { recursive: true })
        copyFileSync(join(repo, 'scripts/ci-docs-only.mjs'), join(dir, '.base-classifier/scripts/ci-docs-only.mjs'))
        copyFileSync(join(repo, 'scripts/lib/expected-checks.mjs'), join(dir, '.base-classifier/scripts/lib/expected-checks.mjs'))
      }
      writeFileSync(
        join(bin, 'gh'),
        '#!/bin/sh\n' +
          (opts.ghFails
            ? 'echo "gh: HTTP 403 rate limited" >&2\nexit 1\n'
            : 'case "$*" in\n  *pulls/*) cat "$ROWS_FILE";;\n  *commits*) echo "$COMMITS";;\n  *issues*) echo "$ISSUES";;\nesac\n'),
        { mode: 0o755 },
      )
      writeFileSync(join(bin, 'date'), '#!/bin/sh\necho 2026-10-06T00:00:00Z\n', { mode: 0o755 })
      writeFileSync(join(dir, 'rows.jsonl'), (opts.rows ?? []).join('\n'))
      const output = join(dir, 'output')
      const summary = join(dir, 'summary')
      writeFileSync(output, '')
      writeFileSync(summary, '')
      const r = spawnSync('bash', ['-c', script], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          GH_TOKEN: 'x',
          REPO: 'o/r',
          EVENT_NAME: opts.event,
          PR_NUMBER: '7',
          CHANGED_FILES: String(opts.changed ?? (opts.rows ?? []).length),
          ROWS_FILE: join(dir, 'rows.jsonl'),
          COMMITS: opts.commits ?? '1',
          ISSUES: opts.issues ?? '0',
        },
      })
      return {
        code: r.status,
        out: (r.stdout ?? '') + (r.stderr ?? ''),
        output: readFileSync(output, 'utf8').trim(),
        summary: readFileSync(summary, 'utf8').trim(),
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const row = (filename: string, previous_filename: string | null = null) => JSON.stringify({ filename, previous_filename })

  it('a docs-only PR answers run=false, says why, and the step exits 0', () => {
    const r = decide({ event: 'pull_request', rows: [row('docs/a.md'), row('README.md')] })
    expect(r.code).toBe(0)
    expect(r.output).toBe('run=false')
    expect(r.out).toMatch(/docs-only — skipping typecheck, lint and tests \(this job reports success\)/)
    expect(r.summary).toMatch(/docs-only/)
  })

  it('a code PR, CLAUDE.md, and a rename out of code answer run=true', () => {
    for (const rows of [[row('docs/a.md'), row('lib/x.ts')], [row('CLAUDE.md')], [row('docs/moved.md', 'lib/old.ts')]]) {
      const r = decide({ event: 'pull_request', rows })
      expect(r.output, rows.join()).toBe('run=true')
      expect(r.code).toBe(0)
    }
  })

  it('FAILS OPEN: every way the classifier or the API can go wrong answers run=true, never run=false', () => {
    const docs = [row('docs/a.md')]
    const cases: Array<[string, Parameters<typeof decide>[0]]> = [
      ['the base has no classifier yet (the PR that introduces it)', { event: 'pull_request', rows: docs, classifier: false }],
      ['the files API errors', { event: 'pull_request', rows: docs, ghFails: true }],
      ['an empty list', { event: 'pull_request', rows: [], changed: 0 }],
      ['a truncated list (fewer rows than the PR changed)', { event: 'pull_request', rows: docs, changed: 3000 }],
      ['an unparseable row', { event: 'pull_request', rows: ['not json'], changed: 1 }],
      ['no changed_files count in the payload', { event: 'pull_request', rows: docs, changed: '' }],
    ]
    for (const [name, opts] of cases) {
      const r = decide(opts)
      expect(r.output, name).toBe('run=true')
      expect(r.code, name).toBe(0)
    }
  })

  it('a manual dispatch always runs', () => {
    expect(decide({ event: 'workflow_dispatch' }).output).toBe('run=true')
  })

  it('the nightly skips only when main has NOT moved, and runs on a moved main or an API error', () => {
    const quiet = decide({ event: 'schedule', commits: '0' })
    expect(quiet.output).toBe('run=false')
    expect(quiet.out).toMatch(/main has not moved since .* skipping the nightly suite \(this job reports success\)/)
    expect(decide({ event: 'schedule', commits: '1' }).output).toBe('run=true')
    // a quiet main with an open broken-main:checks issue is NOT a healthy main (#1551): run (nightly-decide-broken-main.test.ts has the full table)
    expect(decide({ event: 'schedule', commits: '0', issues: '1' }).output).toBe('run=true')
    expect(decide({ event: 'schedule', ghFails: true }).output).toBe('run=true')
  })

  it('writes exactly one run= line per invocation', () => {
    for (const opts of [
      { event: 'pull_request' as const, rows: [row('docs/a.md')] },
      { event: 'pull_request' as const, rows: [row('lib/a.ts')] },
      { event: 'schedule' as const, commits: '0' },
      { event: 'workflow_dispatch' as const },
    ]) {
      expect(decide(opts).output.split('\n')).toHaveLength(1)
    }
  })
})

// ── whose word counts for a pipeline status — the pure halves ───────────────
// (The gate-level behaviour, with a fake GitHub, is in merge-gate.test.ts.)

import {
  TRUSTED_STATUS_CREATOR,
  guardedStatusContexts,
  partitionStatuses,
  selectLatestStatusPerContext,
} from '../lib/expected-checks.mjs'

// (The run-provenance rules themselves are the vendored scripts/pipeline/lib/guard-provenance.mjs,
// exercised through the gate in merge-gate.test.ts; EW keeps no copy of them to unit-test.)
describe('pipeline status trust — pure functions', () => {
  const WFP = '.github/workflows/pipeline-guards.yml'

  it('guards exactly the reportedBy:status registrations, keyed to their workflow', () => {
    expect(guardedStatusContexts()).toEqual(
      new Map([
        ['Test integrity', WFP],
        ['Hard-stop scan', WFP],
        ['Cross-model review', WFP], // (2026-10-29: a person-posted review status never counts, obliged or not)
      ]),
    )
  })

  it('the trusted creator is the Actions bot', () => {
    expect(TRUSTED_STATUS_CREATOR).toBe('github-actions[bot]')
  })

  it('partitionStatuses ignores a guarded status from anyone else and keeps every other context', () => {
    const rows = [
      { context: 'Hard-stop scan', state: 'success', creator: { login: 'github-actions[bot]' } },
      { context: 'Hard-stop scan', state: 'success', creator: { login: 'ianjamila' } },
      { context: 'Test integrity', state: 'success' },
      { context: 'Vercel', state: 'success', creator: { login: 'vercel[bot]' } },
    ]
    const { trusted, ignored } = partitionStatuses(rows)
    expect(trusted.map((x) => x.context)).toEqual(['Hard-stop scan', 'Vercel'])
    expect(ignored).toEqual([
      { context: 'Hard-stop scan', creator: 'ianjamila', state: 'success' },
      { context: 'Test integrity', creator: null, state: 'success' },
    ])
  })

  it('selectLatestStatusPerContext picks the latest among TRUSTED statuses only', () => {
    const bot = { login: 'github-actions[bot]' }
    const rows = [
      { id: 1, context: 'Hard-stop scan', state: 'failure', created_at: '2026-10-06T09:00:00Z', creator: bot, target_url: 'u' },
      { id: 2, context: 'Hard-stop scan', state: 'success', created_at: '2026-10-06T10:00:00Z', creator: { login: 'ianjamila' }, target_url: 'u' },
    ]
    expect(selectLatestStatusPerContext(rows)).toEqual([{ name: 'Hard-stop scan', bucket: 'fail', state: 'FAILURE', link: 'u' }])
  })
})

// ── Direction 2b: no job may be named like a status-only registration ─────────

describe('statusNameCollisions (Direction 2b)', () => {
  const REG = EXPECTED_CHECKS
  const wfWith = (jobName: string) => `on:\n  pull_request:\njobs:\n  j:\n    name: ${jobName}\n    runs-on: ubuntu-latest\n`

  it.each(['Test integrity', 'Hard-stop scan'])('flags ANY workflow with a job named "%s" — registered or not', (name) => {
    const p = statusNameCollisions(REG, new Map([['.github/workflows/sneaky.yml', wfWith(name)]]))
    expect(p).toHaveLength(1)
    expect(p[0]).toContain('sneaky.yml')
    expect(p[0]).toMatch(/commit STATUS/)
  })

  it('flags a NAMELESS job whose key is the name, since gh reports the key', () => {
    const body = 'on:\n  pull_request:\njobs:\n  Hard-stop scan:\n    runs-on: ubuntu-latest\n'
    expect(statusNameCollisions(REG, new Map([['.github/workflows/k.yml', body]]))).toHaveLength(1)
  })

  it('does not flag a step name, a heredoc, or a job that merely contains the words (STRUCTURE SCOPE)', () => {
    const body =
      'on:\n  pull_request:\njobs:\n  j:\n    name: Hard-stop scan helper\n    steps:\n      - name: Hard-stop scan\n        run: |\n          name: Test integrity\n'
    expect(statusNameCollisions(REG, new Map([['.github/workflows/ok.yml', body]]))).toEqual([])
  })

  it('ignores a registration that is not status-only', () => {
    const reg = [{ name: 'Static guards', workflow: 'x', when: 'always' }]
    expect(statusNameCollisions(reg, new Map([['.github/workflows/a.yml', wfWith('Static guards')]]))).toEqual([])
  })

  it('REAL REPO: no workflow defines such a job (pipeline-guards.yml\'s own job is "pipeline-guards")', () => {
    expect(statusNameCollisions(EXPECTED_CHECKS, real)).toEqual([])
  })

  it('is wired into check-expected-checks.mjs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lint-checks-2b-'))
    try {
      mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true })
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
      for (const f of ['scripts/check-expected-checks.mjs', 'scripts/lib/expected-checks-matchers.mjs']) copyFileSync(join(process.cwd(), f), join(dir, f))
      writeFileSync(
        join(dir, 'scripts/lib/expected-checks.mjs'),
        `export const EXPECTED_CHECKS = ${JSON.stringify([
          { name: 'Test integrity', workflow: '.github/workflows/g.yml', when: 'always', reportedBy: 'status' },
        ])}\nexport const ADVISORY_CHECKS = new Map()\nexport const NON_GATING_JOBS = new Map([['g.yml:guards', 'producer']])\n`,
      )
      writeFileSync(
        join(dir, '.github/workflows/g.yml'),
        'on:\n  pull_request_target:\njobs:\n  guards:\n    name: guards\n    steps:\n      - run: echo "Test integrity"\n',
      )
      writeFileSync(join(dir, '.github/workflows/evil.yml'), wfWith('Test integrity'))
      const r = spawnSync(process.execPath, ['scripts/check-expected-checks.mjs'], { cwd: dir, encoding: 'utf-8' })
      expect(r.status).toBe(1)
      expect(r.stdout + r.stderr).toContain('evil.yml: defines a job named "Test integrity"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
