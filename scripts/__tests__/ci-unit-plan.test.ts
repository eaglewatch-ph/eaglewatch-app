// scripts/ci-unit-plan.mjs + scripts/lib/ci-unit-reach.mjs: the planner of the SHADOW phase of "affected-only Vitest on PR pushes".
// A plan that omits a test the full run would fail is a MISS (counted by scripts/ci-unit-shadow-compare.mjs), and the owner switches
// the real thing on only after 0 misses over >= 150 pairs. These are the seeded negative controls of the design (Rev 2, F2/F3/F5): each one
// is a way an affected-only run would go green while a test that reads or depends on the change stays unrun.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MAX_CHANGED_SOURCES, buildPlan, computePlannerVersion, parseNameStatus, summaryMarkdown } from '../ci-unit-plan.mjs'
import { analyzeModule, buildReach, testsReading } from '../lib/ci-unit-reach.mjs'

const ROOT = resolve(__dirname, '..', '..')
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

/** `git diff --name-status -z -M` output for rows like ['M', 'lib/a.ts'] / ['R100', 'old', 'new']. */
const diffOf = (...rows: string[][]) => rows.map((r) => r.join('\0')).join('\0') + '\0'

type Files = Record<string, string>
async function plan(files: Files, diff: string | null, opts: { related?: string[]; expectedCount?: number | null } = {}) {
  return buildPlan({
    base: SHA_A,
    head: SHA_B,
    diff,
    expectedCount: opts.expectedCount === undefined ? null : opts.expectedCount,
    tracked: Object.keys(files),
    read: (p: string) => files[p] ?? null,
    related: () => opts.related ?? [],
  })
}

// Three tests: one reads docs/rules.md, one reads data through an imported helper, one reads nothing.
const FIXTURE: Files = {
  'lib/__tests__/direct-read.test.ts':
    "import { readFileSync } from 'node:fs'\nimport { join } from 'node:path'\nit('x', () => expect(readFileSync(join(process.cwd(), 'docs/rules.md'), 'utf8')).toContain('a'))",
  'lib/__tests__/indirect-read.test.ts': "import { rules } from '../helper-rules.mjs'\nit('x', () => expect(rules()).toBeTruthy())",
  'lib/helper-rules.mjs':
    "import { readFileSync } from 'node:fs'\nimport { join } from 'node:path'\nexport const rules = () => readFileSync(join(__dirname, 'data/rules.json'), 'utf8')",
  'lib/data/rules.json': '{}',
  'lib/__tests__/unrelated.test.ts': "import { add } from '../add'\nit('x', () => expect(add(1, 2)).toBe(3))",
  'lib/add.ts': 'export const add = (a: number, b: number) => a + b',
  'docs/rules.md': '# rules',
}

describe('affected plan: the text readers `vitest related` cannot see (Codex P1b)', () => {
  it('a test that reads a changed file directly as text is selected (app/dashboard/layout.tsx case)', async () => {
    const p = await plan(FIXTURE, diffOf(['M', 'docs/rules.md']))
    expect(p.mode).toBe('affected')
    expect(p.tests).toContain('lib/__tests__/direct-read.test.ts')
    expect(p.tests).not.toContain('lib/__tests__/unrelated.test.ts')
  })

  it('a test that reads it through an imported helper is selected (F2 dependency reach)', async () => {
    const p = await plan(FIXTURE, diffOf(['M', 'lib/data/rules.json']))
    expect(p.mode).toBe('affected')
    expect(p.tests).toContain('lib/__tests__/indirect-read.test.ts')
    expect(p.tests).not.toContain('lib/__tests__/direct-read.test.ts')
  })

  it('an unresolvable read anywhere in a test reach makes the test always-run, whatever changed', async () => {
    const files: Files = {
      ...FIXTURE,
      'lib/__tests__/computed-read.test.ts': "import { load } from '../loader.mjs'\nit('x', () => load('a'))",
      'lib/loader.mjs': "import { readFileSync } from 'node:fs'\nexport const load = (name) => readFileSync(process.env.DIR + '/' + name, 'utf8')",
    }
    const p = await plan(files, diffOf(['M', 'lib/add.ts']))
    expect(p.mode).toBe('affected')
    expect(p.tests).toContain('lib/__tests__/computed-read.test.ts')
  })

  // R1-B2: `export const load = (p) => readFileSync(p)` has no call site in its own module and nothing follows the argument across modules, so a
  // test calling `load('data/rules.json')` was left out when that JSON changed.
  it('a test whose reach has an exported helper that reads through a parameter is always-run, even though its call site is a literal', async () => {
    const files: Files = {
      ...FIXTURE,
      'lib/__tests__/export-reader.test.ts': "import { load } from '../loader.mjs'\nit('x', () => load('data/rules.json'))",
      'lib/loader.mjs': "import { readFileSync } from 'node:fs'\nexport const load = (p) => readFileSync(p, 'utf8')",
      'lib/__tests__/named-export-reader.test.ts': "import { open } from '../opener.mjs'\nit('x', () => open('data/rules.json'))",
      'lib/opener.mjs': "import { readFileSync } from 'node:fs'\nfunction open(p) { return readFileSync(p, 'utf8') }\nexport { open }",
    }
    const p = await plan(files, diffOf(['M', 'lib/add.ts']))
    expect(p.mode).toBe('affected')
    expect(p.tests).toContain('lib/__tests__/export-reader.test.ts')
    expect(p.tests).toContain('lib/__tests__/named-export-reader.test.ts')
    expect(p.tests).not.toContain('lib/__tests__/direct-read.test.ts')
  })

  // R1-F2 case 1: a changed .snap has no import edge and no fs read naming it, but the full run fails the owning test (CI does not update snapshots).
  it('a changed snapshot file selects its owning test; a snapshot with no known owner sends the plan to full', async () => {
    const files: Files = { ...FIXTURE, 'lib/__tests__/__snapshots__/unrelated.test.ts.snap': 'exports[`x`] = `3`' }
    const p = await plan(files, diffOf(['M', 'lib/__tests__/__snapshots__/unrelated.test.ts.snap']))
    expect(p.mode).toBe('affected')
    expect(p.tests).toEqual(['lib/__tests__/unrelated.test.ts'])
    const orphan = await plan({ ...files, 'lib/__tests__/__snapshots__/gone.test.ts.snap': 'x' }, diffOf(['M', 'lib/__tests__/__snapshots__/gone.test.ts.snap']))
    expect(orphan.mode).toBe('full')
    expect(orphan.why.join(' ')).toMatch(/snapshot/)
  })

  // R1-F2 case 2: a deleted or renamed imported asset is untracked at head, so no import edge resolves to it and `vitest related` cannot start from it.
  it('a deleted or renamed imported data file selects the tests that import it', async () => {
    const files: Files = {
      ...FIXTURE,
      'lib/__tests__/json-import.test.ts': "import cfg from '../data/cfg.json'\nit('x', () => expect(cfg).toBeTruthy())",
      'lib/__tests__/deep-import.test.ts': "import { cfg } from '../cfg-holder'\nit('x', () => expect(cfg).toBeTruthy())",
      'lib/cfg-holder.ts': "import cfg from './data/cfg.json'\nexport { cfg }",
    }
    const deleted = await plan(files, diffOf(['D', 'lib/data/cfg.json']))
    expect(deleted.mode).toBe('affected')
    expect(deleted.tests).toEqual(['lib/__tests__/deep-import.test.ts', 'lib/__tests__/json-import.test.ts'])
    const renamed = await plan(files, diffOf(['R100', 'lib/data/cfg.json', 'lib/data/config.json']))
    expect(renamed.tests).toEqual(['lib/__tests__/deep-import.test.ts', 'lib/__tests__/json-import.test.ts'])
  })

  it('also takes what vitest related reports, plus the changed test itself', async () => {
    const p = await plan(FIXTURE, diffOf(['M', 'lib/add.ts'], ['M', 'lib/__tests__/direct-read.test.ts']), { related: ['lib/__tests__/unrelated.test.ts'] })
    expect(p.tests).toEqual(['lib/__tests__/direct-read.test.ts', 'lib/__tests__/unrelated.test.ts'])
  })

  it('records the base, the head, per-path statuses and the planner version', async () => {
    const p = await plan(FIXTURE, diffOf(['M', 'docs/rules.md'], ['A', 'lib/new.ts']))
    expect(p).toMatchObject({ base: SHA_A, head: SHA_B, plannerVersion: 'test' })
    expect(p.changed).toEqual([
      { path: 'docs/rules.md', status: 'modified' },
      { path: 'lib/new.ts', status: 'added' },
    ])
  })
})

describe('plan falls back to full (fail closed)', () => {
  const full = async (diff: string | null, opts = {}) => {
    const p = await plan(FIXTURE, diff, opts)
    expect(p.mode).toBe('full')
    return p.why.join(' | ')
  }

  it('SQL / supabase change: the migration case a text-reading test (rls-differential) would otherwise miss', async () => {
    expect(await full(diffOf(['A', 'supabase/migrations/20261119000000_x.sql']))).toMatch(/supabase\/ or SQL/)
    expect(await full(diffOf(['M', 'docs/runbooks/2026-11-19-x.sql']))).toMatch(/supabase\/ or SQL/)
    expect(await full(diffOf(['M', 'supabase/config.toml']))).toMatch(/supabase\/ or SQL/)
  })

  it('a deleted source file', async () => {
    expect(await full(diffOf(['D', 'lib/add.ts']))).toMatch(/deleted or renamed/)
  })

  it('a renamed source file (both paths listed)', async () => {
    const p = await plan(FIXTURE, diffOf(['R100', 'lib/add.ts', 'lib/sum.ts']))
    expect(p.mode).toBe('full')
    expect(p.changed).toEqual([{ path: 'lib/sum.ts', status: 'renamed', from: 'lib/add.ts' }])
    expect(p.why.join(' ')).toMatch(/deleted or renamed/)
  })

  it('the __ALL__ sentinel of ci-changed-files.mjs', async () => {
    expect(await full(diffOf(['M', '__ALL__']))).toMatch(/__ALL__/)
  })

  it('package.json, a lockfile, the vitest config or setup, a tsconfig, scripts/lib/vitest-*', async () => {
    for (const f of ['package.json', 'package-lock.json', 'vitest.config.ts', 'vitest.setup.node.ts', 'tsconfig.json', 'scripts/lib/vitest-heavy-slot.mjs', 'packages/x/package.json']) {
      expect(await full(diffOf(['M', f])), f).not.toBe('')
    }
  })

  it('a change to the planner, its proof scripts or the checks workflow', async () => {
    for (const f of ['scripts/ci-unit-plan.mjs', 'scripts/lib/ci-unit-reach.mjs', 'scripts/lib/quick-unit-scan-tests.mjs', '.github/workflows/checks.yml']) {
      expect(await full(diffOf(['M', f])), f).not.toBe('')
    }
  })

  it('more than the cap of changed code files', async () => {
    const rows = Array.from({ length: MAX_CHANGED_SOURCES + 1 }, (_, i) => ['A', `lib/gen/f${i}.ts`])
    expect(await full(diffOf(...rows))).toMatch(/changed code files/)
  })

  it('an unavailable, malformed or incomplete change list', async () => {
    expect(await full(null)).toMatch(/could not list/)
    expect(await full('Z\0lib/a.ts\0')).toMatch(/unreadable status/)
    expect(await full('M\0')).toMatch(/path is missing/)
    expect(await full(diffOf(['U', 'lib/a.ts']))).toMatch(/unmerged/)
    expect(await full(diffOf(['M', 'docs/rules.md']), { expectedCount: 5 })).toMatch(/fewer than the PR's 5/)
  })

  it('an empty list is full unless the PR itself reports zero files', async () => {
    expect(await full('')).toMatch(/not proven empty/)
    expect(await full('', { expectedCount: 3 })).toMatch(/not proven empty/)
    expect((await plan(FIXTURE, '', { expectedCount: 0 })).mode).toBe('affected')
  })

  it('a missing or malformed sha, and any error inside the planner', async () => {
    const bad = await buildPlan({ base: '', head: SHA_B, diff: '', tracked: [], read: () => null, related: () => [] })
    expect(bad.mode).toBe('full')
    const boom = await buildPlan({
      base: SHA_A, head: SHA_B, diff: diffOf(['M', 'lib/add.ts']), tracked: Object.keys(FIXTURE), read: (p: string) => FIXTURE[p] ?? null,
      related: () => { throw new Error('vitest blew up') },
    })
    expect(boom.mode).toBe('full')
    expect(boom.why.join(' ')).toMatch(/planner error: vitest blew up/)
  })
})

describe('parseNameStatus', () => {
  it('reads added / modified / deleted / renamed / copied rows', () => {
    expect(parseNameStatus(diffOf(['A', 'a'], ['M', 'b'], ['D', 'c'], ['R087', 'd', 'e'], ['C75', 'f', 'g']))).toEqual([
      { path: 'a', status: 'added' },
      { path: 'b', status: 'modified' },
      { path: 'c', status: 'deleted' },
      { path: 'e', status: 'renamed', from: 'd' },
      { path: 'g', status: 'added' },
    ])
  })
})

describe('plannerVersion', () => {
  it('changes with ANY planner file, so a planner change restarts the shadow count', () => {
    const base = (f: string) => `source of ${f}`
    const v1 = computePlannerVersion(base)
    expect(computePlannerVersion(base)).toBe(v1)
    expect(computePlannerVersion((f: string) => (f === 'scripts/lib/ci-unit-reach.mjs' ? 'changed' : base(f)))).not.toBe(v1)
  })
})

describe('summaryMarkdown', () => {
  it('names the mode and the selected fraction', async () => {
    const md = summaryMarkdown(await plan(FIXTURE, diffOf(['M', 'docs/rules.md'])))
    expect(md).toMatch(/Mode: \*\*affected\*\*/)
    expect(md).toMatch(/Selected \d+ of 3 test files/)
  })
})

describe('analyzeModule: what a read resolves to', () => {
  const reads = (src: string, path = 'lib/__tests__/x.test.ts') => analyzeModule(path, src)

  it('resolves join(process.cwd()), join(__dirname, ..), resolve(ROOT, ..) and a module-level const', () => {
    const r = reads(`
      import { readFileSync } from 'node:fs'
      import { join, resolve } from 'node:path'
      const ROOT = resolve(__dirname, '..', '..')
      const SRC = join(ROOT, 'app')
      readFileSync(join(process.cwd(), 'a/one.txt'))
      readFileSync(join(__dirname, 'two.txt'))
      readFileSync(join(SRC, 'three.txt'))
      readFileSync('four.txt')
    `)
    expect([...r.reads].sort()).toEqual(['a/one.txt', 'app/three.txt', 'four.txt', 'lib/__tests__/two.txt'])
    expect(r.flags).toEqual([])
  })

  it('resolves a local read helper called with literals, and flags one called with a variable', () => {
    const ok = reads(`
      import fs from 'node:fs'
      import path from 'node:path'
      const ROOT = path.resolve(__dirname, '..', '..')
      const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
      read('.claude/pipeline.yml')
      read('docs/x.md')
    `)
    expect([...ok.reads].sort()).toEqual(['.claude/pipeline.yml', 'docs/x.md'])
    expect(ok.flags).toEqual([])
    const bad = reads(`
      import fs from 'node:fs'
      const read = (rel: string) => fs.readFileSync(rel, 'utf8')
      for (const f of FILES) read(f)
    `)
    expect(bad.flags.join(' ')).toMatch(/not statically known/)
  })

  it('does not treat a temp-directory read as a repo read or as unresolved', () => {
    const r = reads(`
      import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
      import { tmpdir } from 'node:os'
      import { join } from 'node:path'
      const dir = mkdtempSync(join(tmpdir(), 'x-'))
      writeFileSync(join(dir, 'a.json'), '{}')
      readFileSync(join(dir, 'a.json'), 'utf8')
    `)
    expect(r.reads).toEqual([])
    expect(r.flags).toEqual([])
  })

  // R1-F5: join / resolve matched by NAME on any receiver evaluated `['docs','rules.md'].join('/')` as path.join('/') (outside the repo) and
  // `require.resolve('./x.json')` as path.resolve (the wrong base), dropping the read with no flag; a cwd concatenation was read as an absolute path.
  it('treats join / resolve / normalize / dirname as path functions only on a bare name or a path-like receiver', () => {
    const flags = (call: string) => reads(`import { readFileSync } from 'node:fs'\n${call}`).flags.join(' ')
    expect(flags("readFileSync(['docs', 'rules.md'].join('/'))")).toMatch(/not statically known/)
    expect(flags("readFileSync(require.resolve('./x.json'))")).toMatch(/not statically known/)
    expect(flags("readFileSync(ctx.join('docs', 'x.md'))")).toMatch(/not statically known/)
    const ok = reads("import { readFileSync } from 'node:fs'\nimport path from 'node:path'\nreadFileSync(path.join('docs', 'a.md'))\nreadFileSync(path.posix.join('docs', 'b.md'))")
    expect([...ok.reads].sort()).toEqual(['docs/a.md', 'docs/b.md'])
    expect(ok.flags).toEqual([])
  })

  it("keeps a read built from process.cwd() + '/dir' inside the repo instead of calling it an absolute path", () => {
    const r = reads("import { readFileSync } from 'node:fs'\nimport { join } from 'node:path'\nreadFileSync(join(process.cwd() + '/docs', 'x.md'))\nreadFileSync(`${process.cwd()}/docs/y.md`)")
    expect([...r.reads].sort()).toEqual(['docs/x.md', 'docs/y.md'])
    expect(r.flags).toEqual([])
  })

  it('flags a walk, child_process and a computed dynamic import', () => {
    expect(reads("import { readdirSync } from 'node:fs'\nreaddirSync('x')").flags.join(' ')).toMatch(/walks the filesystem/)
    expect(reads("import { spawnSync } from 'node:child_process'\nspawnSync('node', ['x.mjs'])").flags.join(' ')).toMatch(/child_process/)
    expect(reads('const m = await import(`./${name}.ts`)').flags.join(' ')).toMatch(/computed specifier/)
  })
})

describe('buildReach: bounds and aliases', () => {
  it('follows the @/ alias, and puts a test whose reach cannot be followed (unknown alias, over the bound) in the always-run set', () => {
    const files: Files = {
      'a/a.test.ts': "import { x } from '@/lib/x'\nit('a', () => x)",
      'lib/x.ts': "import { readFileSync } from 'node:fs'\nexport const x = readFileSync('data/x.json', 'utf8')",
      'b/b.test.ts': "import { y } from '~/y'\nit('b', () => y)",
      'c/c.test.ts': "import { m1 } from './m1'\nit('c', () => m1)",
      'c/m1.ts': "import { m2 } from './m2'\nexport const m1 = m2",
      'c/m2.ts': 'export const m2 = 1',
    }
    const r = buildReach(Object.keys(files), (p: string) => files[p] ?? null, { maxModules: 2 })
    expect([...(r.readsByTest.get('a/a.test.ts') ?? [])]).toEqual(['data/x.json'])
    expect(r.alwaysRun.get('b/b.test.ts')?.join(' ')).toMatch(/alias the planner cannot follow/)
    expect(r.alwaysRun.get('c/c.test.ts')?.join(' ')).toMatch(/reaches more than 2 modules/)
    expect(r.alwaysRun.has('a/a.test.ts')).toBe(false)
  })

  it('a read of a directory matches a change inside it, a read of a file matches only that file', () => {
    const readsByTest = new Map([['t.test.ts', new Set(['docs/runbooks', 'lib/a.json'])]])
    expect(testsReading(readsByTest, ['docs/runbooks/x.md'])).toEqual(['t.test.ts'])
    expect(testsReading(readsByTest, ['lib/a.json'])).toEqual(['t.test.ts'])
    expect(testsReading(readsByTest, ['lib/b.json', 'docs/other.md'])).toEqual([])
  })
})

// The regression the design names: scripts/__tests__/rls-differential.test.ts imports scripts/sql-arms/20261013090600-rls-b1-differential.mjs,
// which reads the batch's migration files through a computed path. `vitest related` never selects the test for a migration change, so a PR that
// only changes a migration used to go green without it. Two guards: the SQL rule sends such a change to `full`, and, independent of that blanket
// rule (so it still holds if the rule is ever narrowed), the reach analysis alone keeps the test always-run.
describe('real repo: a migration change covers scripts/__tests__/rls-differential.test.ts', () => {
  // Both tests need the reach of the whole real repo (~10 s to build): build it once, on first use, and share it.
  let repo: { tracked: string[]; read: (p: string) => string | null; reach: ReturnType<typeof buildReach> } | undefined
  const realRepo = () => {
    if (repo) return repo
    const ls = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    expect(ls.status).toBe(0)
    const tracked = ls.stdout.split('\n').filter(Boolean)
    const read = (p: string) => {
      const abs = resolve(ROOT, p)
      return existsSync(abs) ? readFileSync(abs, 'utf8') : null
    }
    repo = { tracked, read, reach: buildReach(tracked, read) }
    return repo
  }

  it('forces full, and the reach alone would still run the test', async () => {
    const { tracked, read, reach } = realRepo()
    const migration = tracked.find((p: string) => p.startsWith('supabase/migrations/') && p.endsWith('.sql'))
    expect(migration).toBeTruthy()
    const p = await buildPlan({ base: SHA_A, head: SHA_B, diff: diffOf(['M', migration as string]), tracked, read, related: () => [] })
    expect(p.mode).toBe('full')
    expect(reach.alwaysRun.has('scripts/__tests__/rls-differential.test.ts')).toBe(true)
  }, 120_000)

  it('the dashboard layout source-text test is selected by a change to app/dashboard/layout.tsx, which it reads and does not import', async () => {
    const { reach } = realRepo()
    expect(testsReading(reach.readsByTest, ['app/dashboard/layout.tsx'])).toContain('app/dashboard/__tests__/layout-offline-mounts.test.ts')
  }, 120_000)
})
