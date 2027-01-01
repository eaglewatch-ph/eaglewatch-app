import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import {
  SQL_ARMS_DEP_GLOBS,
  matchesDep,
  needsSqlArms,
  sqlArmsSkipDecision,
  listChangedPaths,
  currentBranch,
} from '../lib/sql-arms-deps.mjs'

// The rule that lets the local full verify skip the 10-30 minute `sql-arms` step. A wrong "skip" is a green verify
// that never replayed the migrations, so every test below pins one way the rule must say "run it".

const SHA = 'a'.repeat(40)
const clean = {
  mode: 'full',
  env: {} as Record<string, string | undefined>,
  mergeBase: SHA,
  branch: 'agent/feature',
  defaultBranch: 'main',
  changed: { ok: true, paths: ['app/dashboard/page.tsx'] } as { ok: boolean; paths: string[]; error?: string },
}

describe('SQL_ARMS_DEP_GLOBS', () => {
  it('is frozen, duplicate-free and only uses the two glob shapes', () => {
    expect(Object.isFrozen(SQL_ARMS_DEP_GLOBS)).toBe(true)
    expect(new Set(SQL_ARMS_DEP_GLOBS).size).toBe(SQL_ARMS_DEP_GLOBS.length)
    for (const g of SQL_ARMS_DEP_GLOBS) {
      const stars = g.includes('*')
      if (stars) expect(g).toMatch(/^[^*]+\/\*\*$/)
      else expect(g).not.toMatch(/[?[\]{}!]/)
      expect(g.startsWith('/')).toBe(false)
    }
  })

  it('lists exactly the agreed inputs', () => {
    expect([...SQL_ARMS_DEP_GLOBS].sort()).toEqual(
      [
        'supabase/migrations/**',
        'scripts/sql-arms/**',
        'scripts/sql-arms-ci-pass-key.mjs',
        'scripts/verify-sql-arms.mjs',
        'scripts/lib/sql-arms-containers.mjs',
        'scripts/lib/sql-arms-attempts.mjs',
        'scripts/lib/sql-arms-exec.mjs',
        'scripts/lib/sql-arms-run-all.mjs',
        'scripts/lib/sql-arms-sentinel.mjs',
        'scripts/lib/sql-arms-shard.mjs',
        'scripts/lib/sql-arms-slots.mjs',
        'scripts/lib/sql-arms-frozen.mjs',
        'scripts/lib/sql-arms-cache.mjs',
        'scripts/lib/sql-arms-trace-child.mjs',
        'scripts/lib/sql-arms-completeness.mjs',
        'scripts/lib/sql-arms-step.mjs',
        'scripts/verify-sql-arms-cached.mjs',
        'scripts/pipeline/lib/locks.mjs',
        'scripts/lib/store-groups-sql-fixture.mjs',
        'lib/movements/status-transitions.ts',
        'lib/option-lists/normalisation-cases.json',
        'lib/movements/attachment-ref.fixture.json',
        'lib/storage/media-ref.fixture.json',
        '__tests__/fixtures/sa-corrections/golden.json',
        'docs/audits/**',
        'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql',
        'docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql',
        'scripts/lib/admin-tier-contract.mjs',
        'scripts/lib/admin-tier-matchers.mjs',
        'scripts/rls-admin-tier/dry-run-wrap.mjs',
        'scripts/lib/rls-differential.mjs',
        'scripts/lib/catalog-checker-invariant.mjs',
        'scripts/rls-admin-tier/**',
        'docs/rls/batches/**',
        'docs/runbooks/2026-10-13-rls-b1-restore.sql',
        'docs/runbooks/2026-10-29-rls-b2-restore.sql',
        'docs/runbooks/2026-11-17-rls-b3a-restore.sql',
        'docs/runbooks/2026-10-30-stats-import-days-rollback.sql',
        'docs/runbooks/2026-11-05-stats-import-returns-rollback.sql',
        'docs/runbooks/2026-11-11-stats-import-windows-rollback.sql',
        'docs/runbooks/2026-11-18-return-now-filed-rollback.sql',
        'docs/runbooks/2026-11-25-loan-followups-rollback.sql',
        'docs/runbooks/2026-12-01-cron-run-results-history-rollback.sql',
        'docs/runbooks/2026-12-11-storage-refs-thumb-protection-restore.sql',
        'docs/runbooks/2026-12-15-storage-claim-hardening-restore.sql',
        'docs/runbooks/2026-12-19-pr-b-store-links-restore.sql',
        'docs/runbooks/2026-12-31-sa-store-links-camarin-restore.sql',
        'docs/runbooks/2026-12-24-mcdo-clear-duplicate-keep-tier1-rollback.sql',
        'docs/runbooks/2026-12-24-mcdo-loose-duplicates-rollback.sql',
        'docs/runbooks/2027-01-08-mcdo-duplicate-rejections-rollback.sql',
        'docs/runbooks/2027-01-13-mcdo-loose-bulk-undo-rollback.sql',
        'docs/runbooks/2027-01-22-mcdo-import-commit-audit-rollback.sql',
        'docs/runbooks/2026-11-21-sa-territory-restore.sql',
        'scripts/lib/sql-arms-deps.mjs',
        '.github/workflows/migration-replay.yml',
      ].sort(),
    )
  })
})

describe('matchesDep', () => {
  it('matches a prefix glob only inside the directory', () => {
    expect(matchesDep('supabase/migrations/**', 'supabase/migrations/0001_x.sql')).toBe(true)
    expect(matchesDep('supabase/migrations/**', 'supabase/migrations/sub/dir/x.sql')).toBe(true)
    expect(matchesDep('supabase/migrations/**', 'supabase/migrations-old/x.sql')).toBe(false)
    expect(matchesDep('supabase/migrations/**', 'supabase/migrations')).toBe(false)
    expect(matchesDep('supabase/migrations/**', 'xsupabase/migrations/a.sql')).toBe(false)
  })
  it('matches a literal only exactly', () => {
    expect(matchesDep('scripts/lib/sql-arms-step.mjs', 'scripts/lib/sql-arms-step.mjs')).toBe(true)
    expect(matchesDep('scripts/lib/sql-arms-step.mjs', 'scripts/lib/sql-arms-step.mjs.bak')).toBe(false)
    expect(matchesDep('scripts/lib/sql-arms-step.mjs', 'scripts/verify-sql-arms.mjs')).toBe(false)
  })
})

describe('needsSqlArms', () => {
  it.each([
    'supabase/migrations/20261001000000_x.sql',
    'scripts/sql-arms/some-arm.sql',
    'scripts/verify-sql-arms.mjs',
    'scripts/lib/sql-arms-containers.mjs',
    'scripts/lib/sql-arms-attempts.mjs',
    'scripts/lib/sql-arms-exec.mjs',
    'scripts/lib/sql-arms-run-all.mjs',
    'scripts/lib/sql-arms-sentinel.mjs',
    'scripts/lib/sql-arms-slots.mjs',
    'scripts/pipeline/lib/locks.mjs',
    'scripts/lib/store-groups-sql-fixture.mjs',
    'lib/movements/status-transitions.ts',
    'lib/option-lists/normalisation-cases.json',
    '__tests__/fixtures/sa-corrections/golden.json',
    'docs/audits/some-audit.json',
    'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql',
    'scripts/lib/sql-arms-deps.mjs',
    'scripts/lib/sql-arms-step.mjs',
    '.github/workflows/migration-replay.yml',
  ])('hits %s', (p) => {
    expect(needsSqlArms([p])).toBe(true)
    expect(needsSqlArms(['app/dashboard/page.tsx', p])).toBe(true)
  })

  it.each([
    'app/dashboard/page.tsx',
    'package.json',
    'package-lock.json',
    'supabase/migrations-old/x.sql',
    'supabase/config.toml',
    'scripts/sql-arms-notes.md',
    'scripts/lib/sql-arms-other.mjs',
    'docs/audits-archive/x.json',
    'docs/superpowers/specs/other.sql',
    '.github/workflows/checks.yml',
    'lib/movements/other.ts',
    'scripts/verify.mjs', // CI calls the runner directly; verify.mjs cannot change what CI proves (spec §6)
  ])('misses %s', (p) => {
    expect(needsSqlArms([p])).toBe(false)
  })

  it('misses an empty list', () => {
    expect(needsSqlArms([])).toBe(false)
  })
})

describe('sqlArmsSkipDecision', () => {
  it('skips a clean full run and names the short sha', () => {
    const d = sqlArmsSkipDecision(clean)
    expect(d.skip).toBe(true)
    expect(d.reason).toBe(`no sql-arms dependency changed vs origin/main @ ${SHA.slice(0, 7)}`)
  })

  it('allows a detached HEAD', () => {
    expect(sqlArmsSkipDecision({ ...clean, branch: 'HEAD' }).skip).toBe(true)
  })

  it.each(['quick', 'partial', undefined])('does not skip in mode %s', (mode) => {
    const d = sqlArmsSkipDecision({ ...clean, mode: mode as string })
    expect(d.skip).toBe(false)
    expect(d.reason).toMatch(/not full/)
    expect(d.kind).toBe('not-full')
  })

  it.each(['1', 'true', 'x'])('does not skip when CI=%s', (ci) => {
    const d = sqlArmsSkipDecision({ ...clean, env: { CI: ci } })
    expect(d).toEqual({ skip: false, reason: 'CI is set: the arms always run in CI', kind: 'ci-env' })
  })

  it('treats CI="" and unset as not in CI', () => {
    expect(sqlArmsSkipDecision({ ...clean, env: { CI: '' } }).skip).toBe(true)
    expect(sqlArmsSkipDecision({ ...clean, env: { CI: undefined } }).skip).toBe(true)
  })

  it('does not skip when VERIFY_SQL_ARMS=always', () => {
    const d = sqlArmsSkipDecision({ ...clean, env: { VERIFY_SQL_ARMS: 'always' } })
    expect(d).toEqual({ skip: false, reason: 'VERIFY_SQL_ARMS=always', kind: 'forced' })
  })

  it('ignores other VERIFY_SQL_ARMS values', () => {
    expect(sqlArmsSkipDecision({ ...clean, env: { VERIFY_SQL_ARMS: 'auto' } }).skip).toBe(true)
  })

  it.each([undefined, null, '', 'abc123', 'g'.repeat(40), 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(40) + '\n'])(
    'does not skip on mergeBase %j',
    (mb) => {
      const d = sqlArmsSkipDecision({ ...clean, mergeBase: mb as string })
      expect(d).toEqual({ skip: false, reason: 'no merge-base with origin/main', kind: 'no-merge-base' })
    },
  )

  it('does not skip on main', () => {
    expect(sqlArmsSkipDecision({ ...clean, branch: 'main' })).toEqual({ skip: false, reason: 'on main', kind: 'default-branch' })
  })

  it.each([null, undefined, ''])('does not skip when the branch is %j', (branch) => {
    expect(sqlArmsSkipDecision({ ...clean, branch: branch as string }).skip).toBe(false)
  })

  it('does not skip when git could not list files', () => {
    const d = sqlArmsSkipDecision({ ...clean, changed: { ok: false, paths: [], error: 'boom' } })
    expect(d).toEqual({ skip: false, reason: 'git could not list changed files: boom', kind: 'git-error' })
    expect(sqlArmsSkipDecision({ ...clean, changed: null as never }).skip).toBe(false)
  })

  it('does not skip on an empty or missing path list', () => {
    expect(sqlArmsSkipDecision({ ...clean, changed: { ok: true, paths: [] } })).toEqual({
      skip: false,
      reason: 'nothing changed vs the merge-base',
      kind: 'no-changes',
    })
    expect(sqlArmsSkipDecision({ ...clean, changed: { ok: true } as never }).skip).toBe(false)
  })

  it('does not skip when a dependency changed and names the first one', () => {
    const d = sqlArmsSkipDecision({
      ...clean,
      changed: { ok: true, paths: ['app/a.tsx', 'supabase/migrations/1.sql', 'scripts/lib/sql-arms-step.mjs'] },
    })
    expect(d).toEqual({ skip: false, reason: 'a sql-arms dependency changed: supabase/migrations/1.sql', kind: 'deps-changed' })
  })
})

describe('listChangedPaths / currentBranch (real git repo)', () => {
  let root = ''
  let base = ''
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim()
  const write = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), body)
  }

  // A git hook exports GIT_DIR / GIT_INDEX_FILE, which would point the temp repo at the real one.
  const savedGitEnv: Record<string, string | undefined> = {}
  beforeAll(() => {
    for (const k of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) {
      savedGitEnv[k] = process.env[k]
      delete process.env[k]
    }
    root = mkdtempSync(join(tmpdir(), 'sql-arms-deps-'))
    sh('init', '-q', '-b', 'main')
    sh('config', 'user.email', 't@example.invalid')
    sh('config', 'user.name', 'Test')
    sh('config', 'commit.gpgsign', 'false')
    write('keep.txt', 'keep\n')
    write('edit.txt', 'v1\n')
    write('gone.txt', 'bye\n')
    write('old-name.txt', 'rename me, with enough content to be recognised as a rename\n'.repeat(5))
    write('.gitignore', 'ignored.log\n')
    sh('add', '.')
    sh('commit', '-q', '-m', 'base')
    base = sh('rev-parse', 'HEAD')
  })

  afterAll(() => {
    for (const [k, v] of Object.entries(savedGitEnv)) if (v !== undefined) process.env[k] = v
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it('reports nothing for a clean tree', () => {
    expect(listChangedPaths({ cwd: root, base })).toEqual({ ok: true, paths: [] })
  })

  it('reports the branch name, and HEAD when detached', () => {
    expect(currentBranch({ cwd: root })).toBe('main')
    expect(currentBranch({ cwd: join(root, 'does-not-exist') })).toBeNull()
  })

  it('lists committed, staged, unstaged, untracked, deleted, renamed and oddly named files', () => {
    // committed after base
    write('committed.txt', 'c\n')
    sh('add', 'committed.txt')
    sh('commit', '-q', '-m', 'later')
    // staged only
    write('staged.txt', 's\n')
    sh('add', 'staged.txt')
    // unstaged edit
    write('edit.txt', 'v2\n')
    // untracked, plus an ignored one that must not appear
    write('untracked.txt', 'u\n')
    write('ignored.log', 'x\n')
    // deleted (unstaged)
    rmSync(join(root, 'gone.txt'))
    // renamed (staged)
    sh('mv', 'old-name.txt', 'new-name.txt')
    // odd names
    write('has space.txt', 'sp\n')
    write('has\nnewline.txt', 'nl\n')

    const r = listChangedPaths({ cwd: root, base })
    expect(r.ok).toBe(true)
    expect(r.paths).toEqual(
      [
        'committed.txt',
        'edit.txt',
        'gone.txt',
        'has space.txt',
        'has\nnewline.txt',
        'new-name.txt',
        'old-name.txt',
        'staged.txt',
        'untracked.txt',
      ].sort(),
    )
    expect(r.paths).not.toContain('ignored.log')
    expect(r.paths).not.toContain('keep.txt')
  })

  it('sees an unstaged rename as a delete plus an untracked file', () => {
    renameSync(join(root, 'keep.txt'), join(root, 'moved.txt'))
    const r = listChangedPaths({ cwd: root, base })
    expect(r.paths).toContain('keep.txt')
    expect(r.paths).toContain('moved.txt')
  })

  it('lists the whole repo, root-relative, when run from a subdirectory', () => {
    write('sub/dir/inner.txt', 'i\n') // untracked, inside the subdirectory
    write('root-level-untracked.txt', 'r\n') // untracked, ABOVE the subdirectory
    write('edit.txt', 'v3\n') // tracked edit above the subdirectory
    const fromRoot = listChangedPaths({ cwd: root, base })
    const fromSub = listChangedPaths({ cwd: join(root, 'sub', 'dir'), base })
    expect(fromSub.ok).toBe(true)
    expect(fromSub.paths).toContain('root-level-untracked.txt')
    expect(fromSub.paths).toContain('edit.txt')
    expect(fromSub.paths).toContain('sub/dir/inner.txt')
    expect(fromSub.paths).toEqual(fromRoot.paths)
  })

  it('detaches to HEAD', () => {
    sh('checkout', '-q', '--detach')
    expect(currentBranch({ cwd: root })).toBe('HEAD')
  })

  it('fails closed when the base does not exist', () => {
    const r = listChangedPaths({ cwd: root, base: 'deadbeef'.repeat(5) })
    expect(r.ok).toBe(false)
    expect(r.paths).toEqual([])
    expect(r.error).toMatch(/git diff/)
  })

  it('fails closed with no base, or outside a repo', () => {
    expect(listChangedPaths({ cwd: root, base: '' }).ok).toBe(false)
    const outside = mkdtempSync(join(tmpdir(), 'sql-arms-deps-nogit-'))
    try {
      expect(listChangedPaths({ cwd: outside, base: SHA }).ok).toBe(false)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
