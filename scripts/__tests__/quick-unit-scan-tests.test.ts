// scripts/lib/quick-unit-scan-tests.mjs: which Vitest files `verify --quick` must always run because they scan the repo
// (walk directories / globs) instead of importing what they check, so `vitest related` can never relate them to a change.
// Real case: PR #1841 went red after review on three such tests that quick verify had skipped.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decideQuickUnit, findScanTests, planQuickUnit } from '../lib/quick-unit-scan-tests.mjs'

const ROOT = resolve(__dirname, '..', '..')

const find = (files: Record<string, string>) => findScanTests(Object.keys(files), (p: string) => files[p] ?? null)

describe('findScanTests', () => {
  it('picks tests that walk the filesystem or glob', () => {
    expect(
      find({
        'a/__tests__/a.test.ts': "import { readdirSync } from 'node:fs'\nreaddirSync('app')",
        'b/b.test.tsx': "import { globSync } from 'node:fs'\nglobSync('**/*.ts')",
        'c/c.test.ts': "import { glob } from 'glob'\nawait glob('**/*.ts')",
        'd/d.test.ts': "const { promises: fs } = require('node:fs'); await fs.readdir('x')",
        'e/e.test.ts': "import fg from 'fast-glob'",
        'f/f.test.ts': "import { opendirSync } from 'node:fs'\nopendirSync('app')",
      }),
    ).toEqual(['a/__tests__/a.test.ts', 'b/b.test.tsx', 'c/c.test.ts', 'd/d.test.ts', 'e/e.test.ts', 'f/f.test.ts'])
  })

  it('ignores a test that only imports what it checks', () => {
    expect(find({ 'a/a.test.ts': "import { x } from './a'\nit('x', () => expect(x()).toBe(1))" })).toEqual([])
  })

  it('ignores non-test files', () => {
    expect(find({ 'lib/walk.ts': "readdirSync('.')", 'scripts/walk.mjs': "readdirSync('.')", 'a/a.test.md': 'readdirSync' })).toEqual([])
  })

  it('ignores e2e/, scripts/pipeline/ and node_modules/ paths', () => {
    expect(
      find({
        'e2e/walk.test.ts': "readdirSync('.')",
        'scripts/pipeline/x/walk.test.ts': "readdirSync('.')",
        'node_modules/pkg/walk.test.ts': "readdirSync('.')",
        'lib/node_modules/pkg/walk.test.ts': "readdirSync('.')",
      }),
    ).toEqual([])
  })

  it('honours the opt-in marker comment', () => {
    expect(find({ 'a/a.test.ts': "// verify-quick: always\nit('x', () => scanThroughSomeHelper())" })).toEqual(['a/a.test.ts'])
  })

  it('catches a test whose imported helper does the walking', () => {
    expect(
      find({
        'lib/__tests__/p.test.ts': "import { collect } from '../../scripts/gen.mjs'",
        'scripts/gen.mjs': "import { readdirSync } from 'node:fs'\nexport const collect = () => readdirSync('app')",
        'lib/__tests__/q.test.ts': "import { other } from '../../scripts/other.mjs'",
        'scripts/other.mjs': 'export const other = 1',
      }),
    ).toEqual(['lib/__tests__/p.test.ts'])
  })

  it('returns sorted, unique paths', () => {
    const out = findScanTests(['z.test.ts', 'a.test.ts', 'z.test.ts', 'm.test.ts'], () => 'readdirSync(x)')
    expect(out).toEqual(['a.test.ts', 'm.test.ts', 'z.test.ts'])
  })

  it('tolerates an unreadable file', () => {
    expect(findScanTests(['a.test.ts'], () => null)).toEqual([])
  })
})

describe('planQuickUnit', () => {
  const scans = ['lib/__tests__/scan.test.ts', 'a/page-routes.test.ts']

  it('runs the scan tests for a SQL-only or YAML-only change', () => {
    expect(planQuickUnit({ changed: ['supabase/migrations/20261112000000_x.sql', '.github/workflows/ci.yml'], sources: [], scanTests: scans })).toEqual({
      run: scans,
    })
  })

  it('runs the scan tests for a deletion-only change', () => {
    expect(planQuickUnit({ changed: ['app/old/page.tsx'], sources: [], scanTests: scans })).toEqual({ run: scans })
  })

  it('runs nothing when nothing changed', () => {
    expect(planQuickUnit({ changed: [], sources: [], scanTests: scans })).toEqual({ run: [] })
  })

  it('runs the union of changed sources and scan tests, de-duplicated', () => {
    expect(
      planQuickUnit({ changed: ['lib/a.ts', 'lib/__tests__/scan.test.ts'], sources: ['lib/a.ts', 'lib/__tests__/scan.test.ts'], scanTests: scans }).run,
    ).toEqual(['lib/a.ts', 'lib/__tests__/scan.test.ts', 'a/page-routes.test.ts'])
  })

  it('runs only the changed sources when the repo has no scan test', () => {
    expect(planQuickUnit({ changed: ['lib/a.ts'], sources: ['lib/a.ts'], scanTests: [] })).toEqual({ run: ['lib/a.ts'] })
  })
})

// The real rule of the unit step: scripts/verify-quick-unit.mjs only gathers git output, calls decideQuickUnit and exits on its result.
describe('decideQuickUnit', () => {
  const scans = ['lib/__tests__/scan.test.ts', 'a/page-routes.test.ts']
  const BASE = 'a'.repeat(40)
  const decide = (over: Record<string, unknown> = {}) =>
    decideQuickUnit({ base: BASE, diffText: '', untrackedText: '', exists: () => true, scanTests: scans, ...over }) as any

  it('does NOT skip on a SQL-only diff: the scan tests run', () => {
    const r = decide({ diffText: 'supabase/migrations/20261112000000_x.sql\0.github/workflows/ci.yml\0' })
    expect(r.ok).toBe(true)
    expect(r.skip).toBe(false)
    expect(r.sources).toEqual([])
    expect(r.run).toEqual(scans)
  })

  it('does NOT skip on a deletion-only diff, and never hands the deleted path to vitest', () => {
    const r = decide({ diffText: 'app/old/page.tsx\0', exists: (p: string) => p !== 'app/old/page.tsx' })
    expect(r.skip).toBe(false)
    expect(r.changed).toEqual(['app/old/page.tsx'])
    expect(r.sources).toEqual([])
    expect(r.run).toEqual(scans)
    expect(r.run).not.toContain('app/old/page.tsx')
  })

  it('skips when the diff and the untracked list are both empty and the base is known', () => {
    const r = decide()
    expect(r).toMatchObject({ ok: true, skip: true, run: [] })
    expect(r.message).toMatch(/nothing changed/)
  })

  it('does not look for scan tests when it skips', () => {
    const r = decide({
      scanTests: () => {
        throw new Error('scan discovery must be lazy')
      },
    })
    expect(r.skip).toBe(true)
  })

  it('runs the union of changed sources (diff + untracked) and scan tests, de-duplicated', () => {
    const r = decide({ diffText: 'lib/a.ts\0lib/__tests__/scan.test.ts\0', untrackedText: 'lib/a.ts\0lib/new.tsx\0' })
    expect(r.skip).toBe(false)
    expect(r.changed).toEqual(['lib/__tests__/scan.test.ts', 'lib/a.ts', 'lib/new.tsx'])
    expect(r.run).toEqual(['lib/__tests__/scan.test.ts', 'lib/a.ts', 'lib/new.tsx', 'a/page-routes.test.ts'])
  })

  it('reads NUL-delimited git output, so a non-ASCII path is a source (git -z does not quote it)', () => {
    const r = decide({ diffText: 'app/caf\u00e9.tsx\0lib/a.ts\0', untrackedText: 'lib/na\u00efve file.ts\0' })
    expect(r.changed).toEqual(['app/caf\u00e9.tsx', 'lib/a.ts', 'lib/na\u00efve file.ts'])
    expect(r.sources).toEqual(['app/caf\u00e9.tsx', 'lib/a.ts', 'lib/na\u00efve file.ts'])
  })

  it('never passes non-source, e2e/ or scripts/pipeline/ files as sources', () => {
    const r = decide({ diffText: 'README.md\0supabase/x.sql\0e2e/a.spec.ts\0scripts/pipeline/p.mjs\0lib/a.ts\0lib/styles.css\0' })
    expect(r.sources).toEqual(['lib/a.ts'])
    expect(r.run).toEqual(['lib/a.ts', ...scans])
  })

  it('fails closed when the merge-base is unknown: never skips, even with an empty diff', () => {
    for (const base of [null, '', '   ']) {
      const r = decide({ base })
      expect(r.skip).toBeFalsy()
      expect(r.ok).toBe(false)
      expect(r.message).toMatch(/merge-base with origin\/main/)
      expect(r.message).toMatch(/git fetch origin main/)
    }
  })

  it('fails closed when git could not list the changes', () => {
    expect(decide({ diffText: null })).toMatchObject({ ok: false })
    expect(decide({ untrackedText: null })).toMatchObject({ ok: false })
    expect(decide({ diffText: null }).skip).toBeFalsy()
  })
})

// The sql-arms dependency tests read no changed file by import (a runbook .sql or a scripts/sql-arms spec is only text to them), so a
// change to those inputs selects them explicitly (SQL_ARMS_DEPS_TESTS in scripts/lib/quick-unit-scan-tests.mjs).
describe('sql-arms-deps tests are selected by the change they guard', () => {
  const DEPS = [
    'scripts/__tests__/sql-arms-deps-ci-coverage.test.ts',
    'scripts/__tests__/sql-arms-deps-completeness.test.ts',
    'scripts/__tests__/sql-arms-deps.test.ts',
  ]
  const plan = (changed: string[], exists?: (p: string) => boolean) =>
    (planQuickUnit({ changed, sources: [], scanTests: [], ...(exists ? { exists } : {}) }) as { run: string[] }).run

  it('a scripts/sql-arms/** change, a docs/runbooks/*.sql change or scripts/lib/sql-arms-deps.mjs selects all three', () => {
    for (const p of ['scripts/sql-arms/20261211100000-x.mjs', 'scripts/sql-arms/sub/dir/y.mjs', 'docs/runbooks/2026-12-11-x.sql', 'scripts/lib/sql-arms-deps.mjs']) {
      expect(plan([p])).toEqual(DEPS)
    }
  })

  it('an unrelated change, a runbook that is not .sql and a nested docs/runbooks path select none', () => {
    for (const p of ['lib/a.ts', 'docs/runbooks/README.md', 'docs/runbooks/sub/x.sql', 'scripts/sql-arms-notes.md', 'scripts/lib/sql-arms-cache.mjs']) {
      expect(plan([p])).toEqual([])
    }
  })

  it('adds them once next to the other tests, and never a file that does not exist', () => {
    expect(planQuickUnit({ changed: ['scripts/sql-arms/a.mjs'], sources: ['scripts/sql-arms/a.mjs', DEPS[2]], scanTests: ['x.test.ts'] }).run).toEqual([
      'scripts/sql-arms/a.mjs', DEPS[2], 'x.test.ts', DEPS[0], DEPS[1],
    ])
    expect(plan(['scripts/sql-arms/a.mjs'], (p) => p !== DEPS[1])).toEqual([DEPS[0], DEPS[2]])
  })

  it('decideQuickUnit hands them to vitest for a committed runbook change', () => {
    const d = decideQuickUnit({ base: 'abc123', diffText: 'docs/runbooks/2026-12-11-x.sql\0', untrackedText: '', exists: () => true, scanTests: [] })
    expect(d.ok && !d.skip && d.run).toEqual(DEPS)
  })

  it('the three files exist in the repo', () => {
    for (const f of DEPS) expect(existsSync(resolve(ROOT, f))).toBe(true)
  })
})

// #2893: sql-arms-cache.test.ts is a scan test only by accident (readdirSync on temp dirs); its 'every real spec' case traces every spec and
// timed out (120 s) on unrelated branches under machine load. Quick verify runs it only when a change touches an sql-arms input.
describe('sql-arms-cache test is selected only by an sql-arms input', () => {
  const CACHE = 'scripts/__tests__/sql-arms-cache.test.ts'
  const run = (changed: string[]) => (planQuickUnit({ changed, sources: changed.filter((p) => /\.tsx?$/.test(p)), scanTests: [CACHE, 'x.test.ts'] }) as { run: string[] }).run

  it('an app-only change does not select it, other scan tests still run', () => {
    expect(run(['app/dashboard/page.tsx'])).toEqual(['app/dashboard/page.tsx', 'x.test.ts'])
    expect(run(['docs/agent-guide/a.md'])).toEqual(['x.test.ts'])
  })

  it('a scripts/sql-arms spec, a migration or a sql-arms lib selects it', () => {
    for (const p of ['scripts/sql-arms/20261211100000-x.mjs', 'supabase/migrations/20261211100000_x.sql', 'scripts/lib/sql-arms-cache.mjs']) {
      expect(run([p])).toContain(CACHE)
    }
  })

  it('a change or deletion under its own fixtures selects it (traceSpec reads them, vitest related cannot see a deleted .sql)', () => {
    for (const p of ['scripts/__tests__/fixtures/sql-arms-cache/plain/supabase/migrations/m.sql', 'scripts/__tests__/fixtures/sql-arms-cache/race-arm/a.mjs']) {
      expect(run([p])).toContain(CACHE)
    }
  })

  it('editing the test itself runs it (a changed source)', () => {
    expect(run([CACHE])).toEqual([CACHE, 'x.test.ts'])
  })
})

describe('against the real repo', () => {
  it('detects the three whole-repo scans PR #1841 tripped over', () => {
    const ls = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    expect(ls.status).toBe(0)
    const found = findScanTests(ls.stdout.split('\n').filter(Boolean), (p: string) => {
      const abs = resolve(ROOT, p)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    })
    expect(found).toEqual(
      expect.arrayContaining([
        '__tests__/rate-limit-enforcement.test.ts',
        'lib/nav/__tests__/dashboard-links.test.ts',
        'lib/nav/breadcrumbs/__tests__/page-routes.test.ts',
      ]),
    )
  })

  it('the real scan list contains the sql-arms cache test, so the conditional above is not vacuous', () => {
    const ls = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    expect(ls.status).toBe(0)
    const scanTests = findScanTests(ls.stdout.split('\n').filter(Boolean), (p: string) => {
      const abs = resolve(ROOT, p)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    })
    expect(scanTests).toContain('scripts/__tests__/sql-arms-cache.test.ts')
    const decide = (diffText: string) => decideQuickUnit({ base: 'abc123', diffText, untrackedText: '', exists: () => true, scanTests })
    const app = decide('app/dashboard/page.tsx\0')
    expect(app.ok && !app.skip && app.run).not.toContain('scripts/__tests__/sql-arms-cache.test.ts')
    const mig = decide('supabase/migrations/20261211100000_x.sql\0')
    expect(mig.ok && !mig.skip && mig.run).toContain('scripts/__tests__/sql-arms-cache.test.ts')
  })

  it('selects the dashboard layout source-text test, which reads app/dashboard/layout.tsx instead of importing it', () => {
    const ls = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    expect(ls.status).toBe(0)
    const read = (p: string) => {
      const abs = resolve(ROOT, p)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    }
    const tracked = ls.stdout.split('\n').filter(Boolean)
    const layoutTests = tracked.filter((p: string) => /^__tests__\/app\/dashboard\/layout-[^/]*\.test\.tsx?$/.test(p))
    expect(layoutTests.length).toBeGreaterThan(0)
    const scanTests = findScanTests(tracked, read)
    // Every layout-*.test.ts is picked up, so a change to app/dashboard/layout.tsx (which no test imports) runs them in quick verify.
    expect(scanTests).toEqual(expect.arrayContaining(layoutTests))
    const d = decideQuickUnit({ base: 'abc123', diffText: 'app/dashboard/layout.tsx\0', untrackedText: '', exists: () => true, scanTests })
    expect(d.ok && !d.skip && d.run).toEqual(expect.arrayContaining(['app/dashboard/layout.tsx', ...layoutTests]))
  })
})
