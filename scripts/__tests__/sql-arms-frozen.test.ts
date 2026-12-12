import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FROZEN_PROOFS,
  FROZEN_SHARED_INPUTS,
  frozenSkipDecision,
  listChangedSince,
  registryProblems,
  resolveBase,
} from '../lib/sql-arms-frozen.mjs'

// A frozen proof is skipped only on a POSITIVE, COMPLETE answer: a real list of changed files and none of them an input.
// A wrong "skip" is a green SQL-arms job that proves nothing, so most cases here are ones that must still RUN.

type Proof = { spec: string; inputs: readonly string[]; frozen: string; pr: string }
type Decision = { skip: Set<string>; run: string[]; reasons: Record<string, string> }
const decide = frozenSkipDecision as (o: { frozen?: unknown; shared?: unknown; changed?: unknown }) => Decision
const changedSince = listChangedSince as (o: { cwd?: string; base: string }) => string[] | null
const problemsOf = registryProblems as (o: { frozen: unknown; shared: unknown; root?: string; exists?: (p: string) => boolean }) => string[]
const resolveRef = resolveBase as (o: { cwd?: string; base: string }) => string | null
const PROOFS = FROZEN_PROOFS as readonly Proof[]
const SHARED = FROZEN_SHARED_INPUTS as readonly string[]

const REPO_ROOT = resolve(__dirname, '..', '..')
const B1_SPEC = 'scripts/sql-arms/20261013090600-rls-b1-differential.mjs'
const B1_NAME = '20261013090600-rls-b1-differential.mjs'
const proofOf = (spec: string) => PROOFS.find((p) => p.spec === spec) as Proof
const b1 = proofOf(B1_SPEC)
// Every frozen batch differential: its spec, its restore runbook, its batch definition and how many units it applies.
const BATCHES = [
  { label: 'B1', spec: B1_SPEC, restore: 'docs/runbooks/2026-10-13-rls-b1-restore.sql', units: 7, load: () => import('../rls-admin-tier/batches/b1.mjs') },
  { label: 'B2', spec: 'scripts/sql-arms/20261030090700-rls-b2-differential.mjs', restore: 'docs/runbooks/2026-10-29-rls-b2-restore.sql', units: 8, load: () => import('../rls-admin-tier/batches/b2.mjs') },
  { label: 'B3a', spec: 'scripts/sql-arms/20261216090800-rls-b3a-differential.mjs', restore: 'docs/runbooks/2026-11-17-rls-b3a-restore.sql', units: 8, load: () => import('../rls-admin-tier/batches/b3a.mjs') },
]

describe('frozenSkipDecision', () => {
  // The decision rule is exercised on the B1 entry alone, so each expectation names exactly one spec; the real registry
  // (B1, B2, B3a) is checked below.
  const frozen = [b1]
  const run = (changed: unknown) => decide({ frozen, shared: SHARED, changed })

  it('skips a frozen spec when nothing it depends on changed', () => {
    const d = run(['app/page.tsx', 'docs/notes.md'])
    expect([...d.skip]).toEqual([B1_NAME])
    expect(d.run).toEqual([])
  })

  it('skips on an empty change list (a known-clean tree), but never on a missing one', () => {
    expect([...run([]).skip]).toEqual([B1_NAME])
    expect([...run(null).skip]).toEqual([])
    expect([...run(undefined).skip]).toEqual([])
    expect([...run('supabase/migrations/x.sql').skip]).toEqual([])
  })

  it('runs the spec when ANY one of its own inputs changed', () => {
    for (const input of b1.inputs) {
      const d = run(['unrelated.txt', input])
      expect(d.skip.size, input).toBe(0)
      expect(d.run, input).toEqual([B1_NAME])
      expect(d.reasons[B1_NAME]).toContain(input)
    }
  })

  it('runs every frozen spec when a shared input changed', () => {
    for (const shared of SHARED) {
      const d = run([shared])
      expect(d.skip.size, shared).toBe(0)
      expect(d.run, shared).toEqual([B1_NAME])
      expect(d.reasons[B1_NAME]).toContain('shared input')
    }
    const two: Proof[] = [b1, { spec: 'scripts/sql-arms/zz-other.mjs', inputs: ['scripts/sql-arms/zz-other.mjs'], frozen: '2026-01-01', pr: '#1' }]
    const d = decide({ frozen: two, shared: SHARED, changed: ['scripts/verify-sql-arms.mjs'] })
    expect(d.run.sort()).toEqual([B1_NAME, 'zz-other.mjs'])
  })

  it('runs everything when the changed list is null (git could not say)', () => {
    const d = run(null)
    expect(d.skip.size).toBe(0)
    expect(d.run).toEqual([B1_NAME])
    expect(d.reasons[B1_NAME]).toMatch(/unavailable/)
  })

  it('skips on an unrelated migration change', () => {
    expect([...run(['supabase/migrations/20261014000000_something_else.sql']).skip]).toEqual([B1_NAME])
  })

  it('skips on another spec changing, but runs when a B1 migration changed', () => {
    expect([...run(['scripts/sql-arms/20261014000000-other.mjs']).skip]).toEqual([B1_NAME])
    expect(run(['supabase/migrations/20261013090600_rls_b1_a1_active_user.sql']).skip.size).toBe(0)
  })

  it('a new batch file (b2.mjs) does not touch B1, which skips unless it imports it', () => {
    expect([...run(['scripts/rls-admin-tier/batches/b2.mjs', 'docs/rls/batches/b2.prod.json']).skip]).toEqual([B1_NAME])
    // b1.mjs is registered by exact name: editing it runs the proof
    expect(run(['scripts/rls-admin-tier/batches/b1.mjs']).skip.size).toBe(0)
  })

  it('does not match by prefix or substring', () => {
    expect([...run(['scripts/lib/rls-differential.mjs.bak', 'xscripts/verify-sql-arms.mjs', 'docs/rls/batches']).skip]).toEqual([B1_NAME])
  })

  it('fails closed on malformed input', () => {
    // a non-string among the changed paths: cannot be trusted
    expect(run(['ok.txt', 7]).skip.size).toBe(0)
    // a malformed shared list
    expect(decide({ frozen, shared: null, changed: [] }).skip.size).toBe(0)
    expect(decide({ frozen, shared: ['', 1], changed: [] }).skip.size).toBe(0)
    // entries with no spec, no inputs or an empty inputs list run
    const bad = decide({ frozen: [{ spec: B1_SPEC }, { spec: 'scripts/sql-arms/e.mjs', inputs: [] }, {}, null], shared: SHARED, changed: [] })
    expect(bad.skip.size).toBe(0)
    expect(bad.run.length).toBe(4)
    // no registry at all: nothing to skip, nothing claimed
    expect(decide({ shared: SHARED, changed: [] }).skip.size).toBe(0)
  })
})

describe('the real registry', () => {
  it('is well formed and every path in it exists in the tree', () => {
    expect(problemsOf({ frozen: PROOFS, shared: SHARED, root: REPO_ROOT })).toEqual([])
  })

  it('registers exactly B1, B2 and B3a, each with exact files only (no globs)', () => {
    expect(PROOFS.map((p) => p.spec).sort()).toEqual(BATCHES.map((b) => b.spec).sort())
    for (const { spec, restore } of BATCHES) {
      const proof = proofOf(spec)
      expect(proof, spec).toBeDefined()
      for (const p of [...proof.inputs, ...SHARED]) expect(p, p).not.toMatch(/[*?[\]{}]|\/$/)
      expect(proof.inputs).toContain(spec)
      expect(proof.inputs).toContain(restore)
    }
  })

  it('keeps the B2 lock probes out of the registry (they are not a frozen proof)', () => {
    expect(PROOFS.map((p) => p.spec)).not.toContain('scripts/sql-arms/20261030090701-rls-b2-lock-probes.mjs')
  })

  it('lists the runner, every lib it imports, this file and the workflow as shared inputs', () => {
    const runner = readFileSync(join(REPO_ROOT, 'scripts/verify-sql-arms.mjs'), 'utf8')
    const imported = [...runner.matchAll(/from '(\.\/[^']+\.mjs)'/g)].map((m) => `scripts/${m[1].replace(/^\.\//, '')}`)
    expect(imported.length).toBeGreaterThan(4)
    for (const f of imported) expect(SHARED, f).toContain(f)
    expect(SHARED).toContain('scripts/verify-sql-arms.mjs')
    expect(SHARED).toContain('scripts/lib/sql-arms-frozen.mjs')
    expect(SHARED).toContain('.github/workflows/migration-replay.yml')
  })

  // The registry is only as good as its `inputs`. Walk the spec's RELATIVE import closure and its string-literal repo
  // paths statically (the spec is never executed) and require every one in the list, so a new import or a new file the
  // spec reads is a red test rather than a proof frozen against an incomplete input set.
  it.each(BATCHES)('covers the import closure and every repo path $spec names', ({ spec }) => {
    const proof = proofOf(spec)
    const seen = new Set<string>()
    const literalPaths = new Set<string>()
    const visit = (rel: string) => {
      if (seen.has(rel)) return
      seen.add(rel)
      const text = readFileSync(join(REPO_ROOT, rel), 'utf8')
      for (const m of text.matchAll(/(?:from|import)\s*\(?\s*'(\.{1,2}\/[^']+)'/g)) {
        const target = join(dirname(rel), m[1]).replace(/\\/g, '/')
        if (/\.(mjs|js)$/.test(target)) visit(target)
        else if (target.endsWith('.json')) seen.add(target)
      }
      if (rel === spec) {
        for (const m of text.matchAll(/'((?:docs|supabase|scripts|lib)\/[\w./-]+\.(?:json|sql|mjs|ts))'/g)) literalPaths.add(m[1])
      }
    }
    visit(spec)
    for (const f of seen) expect(proof.inputs, `${f} is imported by the frozen spec but not in its inputs`).toContain(f)
    for (const f of literalPaths) expect(proof.inputs, `${f} is read by the frozen spec but not in its inputs`).toContain(f)
    expect(seen.size).toBeGreaterThanOrEqual(8)
  })

  it.each(BATCHES)('names every $label migration the batch definition lists', async ({ spec, label, load, units }) => {
    const proof = proofOf(spec)
    const batch = (await load()).default as { units: { stamp: string; slug: string }[]; dumpDate: string }
    const files = batch.units.map((u) => `supabase/migrations/${u.stamp}_${u.slug}.sql`)
    expect(files.length).toBe(units)
    for (const f of files) expect(proof.inputs, f).toContain(f)
    expect(proof.inputs).toContain(`docs/runbooks/${batch.dumpDate}-rls-${label.toLowerCase()}-restore.sql`)
  })
})

describe('registryProblems (stale or malformed registry)', () => {
  const ok = (frozen: unknown, shared: unknown = ['a/shared.mjs'], have: string[] = []) =>
    problemsOf({ frozen, shared, root: '/r', exists: (p: string) => have.includes(p.replace(/^\/r\//, '')) })
  const entry = (over: Record<string, unknown> = {}) => ({ spec: 'scripts/sql-arms/s.mjs', inputs: ['scripts/sql-arms/s.mjs', 'in/a.sql'], frozen: '2026-10-14', pr: '#1', ...over })
  const all = ['a/shared.mjs', 'scripts/sql-arms/s.mjs', 'in/a.sql']

  it('accepts a complete registry', () => {
    expect(ok([entry()], ['a/shared.mjs'], all)).toEqual([])
  })

  it('reports a missing spec file, input file and shared file', () => {
    expect(ok([entry()], ['a/shared.mjs'], ['a/shared.mjs', 'in/a.sql']).join('\n')).toMatch(/frozen spec does not exist: scripts\/sql-arms\/s\.mjs/)
    expect(ok([entry()], ['a/shared.mjs'], ['a/shared.mjs', 'scripts/sql-arms/s.mjs']).join('\n')).toMatch(/input does not exist: in\/a\.sql/)
    expect(ok([entry()], ['a/shared.mjs'], ['scripts/sql-arms/s.mjs', 'in/a.sql']).join('\n')).toMatch(/shared input does not exist: a\/shared\.mjs/)
  })

  it('rejects globs, directories, a spec outside scripts/sql-arms, a missing self-input, a bad date and duplicates', () => {
    expect(ok([entry({ inputs: ['scripts/sql-arms/s.mjs', 'docs/**'] })], ['a/shared.mjs'], all).join('\n')).toMatch(/glob or a directory/)
    expect(ok([entry({ inputs: ['scripts/sql-arms/s.mjs', 'docs/'] })], ['a/shared.mjs'], all).join('\n')).toMatch(/glob or a directory/)
    expect(ok([entry({ spec: 'scripts/other/s.mjs' })], ['a/shared.mjs'], all).join('\n')).toMatch(/no valid spec path/)
    expect(ok([entry({ inputs: ['in/a.sql'] })], ['a/shared.mjs'], all).join('\n')).toMatch(/spec itself must be one of its inputs/)
    expect(ok([entry({ frozen: 'yesterday' })], ['a/shared.mjs'], all).join('\n')).toMatch(/YYYY-MM-DD/)
    expect(ok([entry(), entry()], ['a/shared.mjs'], all).join('\n')).toMatch(/registered twice/)
    expect(ok([entry({ inputs: [] })], ['a/shared.mjs'], all).join('\n')).toMatch(/non-empty list/)
  })

  it('rejects a non-array registry or shared list', () => {
    expect(ok(null)).not.toEqual([])
    expect(ok([entry()], 'x', all)).not.toEqual([])
  })
})

describe('listChangedSince', () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const put = (dir: string, rel: string, text = 'x\n') => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text) }

  function makeRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'sql-arms-frozen-'))
    dirs.push(dir)
    git(dir, 'init', '-q', '-b', 'main')
    put(dir, '.gitignore', 'ignored.log\n')
    put(dir, 'docs/rls/batches/b1.prod.json', '{}\n')
    put(dir, 'supabase/migrations/20260101000000_init.sql')
    put(dir, 'app/page.tsx')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    return { dir, base: git(dir, 'rev-parse', 'HEAD') }
  }

  it('is empty on a clean tree', () => {
    const { dir, base } = makeRepo()
    expect(changedSince({ cwd: dir, base })).toEqual([])
  })

  it('reports a committed change, an uncommitted change and an untracked file, but not an ignored one', () => {
    const { dir, base } = makeRepo()
    put(dir, 'app/committed.ts')
    git(dir, 'add', 'app/committed.ts')
    git(dir, 'commit', '-q', '-m', 'c')
    put(dir, 'docs/rls/batches/b1.prod.json', '{"changed":1}\n') // unstaged edit of a tracked file
    put(dir, 'supabase/migrations/20261014000000_new.sql') // untracked
    put(dir, 'ignored.log')
    expect(changedSince({ cwd: dir, base })).toEqual([
      'app/committed.ts',
      'docs/rls/batches/b1.prod.json',
      'supabase/migrations/20261014000000_new.sql',
    ])
  })

  it('reports staged changes, deletions and both names of a rename', () => {
    const { dir, base } = makeRepo()
    git(dir, 'mv', 'app/page.tsx', 'app/renamed.tsx')
    rmSync(join(dir, 'supabase/migrations/20260101000000_init.sql'))
    expect(changedSince({ cwd: dir, base })).toEqual(['app/page.tsx', 'app/renamed.tsx', 'supabase/migrations/20260101000000_init.sql'])
  })

  it('reports repo-relative paths whatever the cwd is', () => {
    const { dir, base } = makeRepo()
    put(dir, 'docs/new.md')
    expect(changedSince({ cwd: join(dir, 'app'), base })).toEqual(['docs/new.md'])
  })

  it('is null for a bad base, an empty base, an option-shaped base, a non-commit and a non-repo cwd', () => {
    const { dir, base } = makeRepo()
    expect(changedSince({ cwd: dir, base: 'origin/does-not-exist' })).toBeNull()
    expect(changedSince({ cwd: dir, base: '' })).toBeNull()
    expect(changedSince({ cwd: dir, base: '--stat' })).toBeNull()
    expect(changedSince({ cwd: dir, base: `${base}:app/page.tsx` })).toBeNull() // a blob, not a commit
    expect(changedSince({ cwd: dir, base: undefined as unknown as string })).toBeNull()
    const notRepo = mkdtempSync(join(tmpdir(), 'sql-arms-frozen-nogit-'))
    dirs.push(notRepo)
    expect(changedSince({ cwd: notRepo, base })).toBeNull()
  })

  it('accepts a ref name and resolves it to the full commit id', () => {
    const { dir, base } = makeRepo()
    git(dir, 'update-ref', 'refs/remotes/origin/main', base)
    expect(resolveRef({ cwd: dir, base: 'origin/main' })).toBe(base)
    expect(changedSince({ cwd: dir, base: 'origin/main' })).toEqual([])
    expect(resolveRef({ cwd: dir, base: 'nope' })).toBeNull()
  })
})

describe('verify-sql-arms --all usage', () => {
  // Every case here is a usage error that exits before single-spec mode; SQLARMS_CACHE_DIR still points at a throwaway path so a
  // case that ever did reach the attempt ledger could not write into the real home cache.
  const runner = (...args: string[]) =>
    spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/verify-sql-arms.mjs'), ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, SQLARMS_CACHE_DIR: join(tmpdir(), `sql-arms-unused-cache-${process.pid}`) },
    })

  it('--skip-frozen without --base is a usage error (exit 2) and runs nothing', () => {
    const r = runner('--all', '--skip-frozen')
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/--skip-frozen needs --base/)
    expect(r.stdout).not.toMatch(/PASS|FAIL|SKIP/)
  })

  it('--base without --skip-frozen, --base with no value, and --skip-frozen without --all are usage errors', () => {
    for (const args of [['--all', '--base', 'origin/main'], ['--all', '--skip-frozen', '--base'], ['--all', '--skip-frozen', '--base', '--keep'], ['--skip-frozen', '--base', 'origin/main']]) {
      const r = runner(...args)
      expect(r.status, args.join(' ')).toBe(2)
      expect(r.stderr, args.join(' ')).toMatch(/usage|needs/)
    }
  })
})
