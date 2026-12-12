// scripts/lib/quick-hooks-lint.mjs: which changed files quick verify's react-hooks ESLint pass lints (PR #2122: an
// exhaustive-deps error passed quick verify because only the full run linted, and only CI ran the full run).
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOOKS_LINT_ROOTS, decideQuickHooksLint } from '../lib/quick-hooks-lint.mjs'

const ROOT = resolve(__dirname, '..', '..')
const BASE = 'abc1234'

const decide = (diff: string[], untracked: string[] = [], exists: (p: string) => boolean = () => true) =>
  decideQuickHooksLint({ base: BASE, diffText: diff.map((p) => `${p}\0`).join(''), untrackedText: untracked.map((p) => `${p}\0`).join(''), exists })

describe('decideQuickHooksLint', () => {
  it('lints the same roots as `npm run lint:hooks`', () => {
    const script = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).scripts['lint:hooks'] as string
    // The roots are the positional tokens after `eslint`; deriving them (not filtering to a known list) catches a root ADDED to the script.
    const tokens = script.split(/\s+/)
    const roots = tokens.slice(tokens.indexOf('eslint') + 1).filter((t) => !t.startsWith('-'))
    expect(roots.length).toBeGreaterThan(0)
    expect(HOOKS_LINT_ROOTS.map((r) => r.replace(/\/$/, ''))).toEqual(roots.map((r) => r.replace(/\/$/, '')))
  })

  it('keeps ts/tsx/js/jsx/mjs/cjs files under app/, components/, hooks/ and lib/', () => {
    const files = ['app/a.tsx', 'components/b/c.ts', 'hooks/d.js', 'lib/e.jsx', 'lib/f.mjs', 'lib/g.cjs', 'lib/h.mts']
    expect(decide(files)).toEqual({ ok: true, skip: false, whole: false, files: [...files].sort() })
  })

  it('drops other roots, other extensions and node_modules', () => {
    const r = decide(['scripts/x.mjs', 'e2e/y.ts', 'supabase/migrations/1.sql', 'app/readme.md', 'lib/data.json', 'public/z.js', 'lib/node_modules/q/i.js', 'applib/x.ts', 'app/ok.ts'])
    expect(r).toEqual({ ok: true, skip: false, whole: false, files: ['app/ok.ts'] })
  })

  it('drops deleted files (they no longer exist)', () => {
    const gone = new Set(['app/deleted.tsx'])
    expect(decide(['app/deleted.tsx', 'app/kept.tsx'], [], (p) => !gone.has(p))).toEqual({ ok: true, skip: false, whole: false, files: ['app/kept.tsx'] })
  })

  it('includes untracked files, de-duplicated with the diff, sorted', () => {
    expect(decide(['lib/b.ts', 'lib/a.ts'], ['lib/a.ts', 'components/new.tsx'])).toEqual({
      ok: true,
      skip: false,
      whole: false,
      files: ['components/new.tsx', 'lib/a.ts', 'lib/b.ts'],
    })
  })

  it('skips (exit 0) when nothing lintable is left', () => {
    for (const r of [decide([]), decide(['scripts/x.mjs', 'README.md']), decide(['app/gone.tsx'], [], () => false)]) {
      expect(r.ok).toBe(true)
      expect((r as { skip: boolean }).skip).toBe(true)
    }
  })

  it('keeps a non-ASCII path (NUL-delimited git output is never quoted)', () => {
    expect(decide(['app/caf\u00e9.tsx', 'lib/a.ts'], ['components/na\u00efve file.tsx'])).toEqual({
      ok: true,
      skip: false,
      whole: false,
      files: ['app/caf\u00e9.tsx', 'components/na\u00efve file.tsx', 'lib/a.ts'],
    })
  })

  it('runs the whole tree when a file that changes lint results for unchanged files changed', () => {
    for (const trigger of ['eslint.config.mjs', 'eslint-suppressions.json', 'package.json', 'package-lock.json']) {
      expect(decide([trigger])).toMatchObject({ ok: true, skip: false, whole: true, reason: expect.stringContaining(trigger) })
      expect(decide(['lib/a.ts'], [trigger])).toMatchObject({ ok: true, skip: false, whole: true })
      // a deleted trigger is still a change
      expect(decide([trigger], [], () => false)).toMatchObject({ whole: true })
    }
  })

  it('goes whole-tree for any root eslint.config.* name ESLint accepts, not only .mjs', () => {
    for (const name of ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts']) {
      expect(decide(['lib/a.ts'], [name])).toMatchObject({ ok: true, skip: false, whole: true, reason: expect.stringContaining(name) })
    }
    expect(decide(['eslint.config.json', 'eslint.config.mjs.bak', 'lib/a.ts'])).toMatchObject({ whole: false })
  })

  it('goes whole-tree for a renamed config (git diff --no-renames lists the old path as a deletion)', () => {
    // old path deleted + new path present, as `git diff --name-only --no-renames -z` prints a rename
    expect(decide(['eslint.config.mjs', 'eslint.config.ts'], [], (p) => p !== 'eslint.config.mjs')).toMatchObject({ whole: true })
    expect(decide(['eslint-suppressions.json', 'config/eslint-suppressions.json'], [], (p) => p !== 'eslint-suppressions.json')).toMatchObject({ whole: true })
  })

  it('does not go whole-tree for same-named files in a subfolder', () => {
    expect(decide(['lib/package.json', 'app/eslint.config.mjs', 'app/eslint.config.js', 'lib/a.ts'])).toMatchObject({ whole: false, files: ['app/eslint.config.js', 'app/eslint.config.mjs', 'lib/a.ts'] })
  })

  it('fails closed on an unknown merge-base (never a skip), telling to fetch', () => {
    for (const base of [null, '', '  ']) {
      const r = decideQuickHooksLint({ base, diffText: '', untrackedText: '', exists: () => true })
      expect(r).toMatchObject({ ok: false, skip: false })
      expect((r as { message: string }).message).toContain('git fetch origin main')
    }
  })

  it('fails closed when git failed', () => {
    expect(decideQuickHooksLint({ base: BASE, diffText: null, untrackedText: '', exists: () => true })).toMatchObject({ ok: false })
    expect(decideQuickHooksLint({ base: BASE, diffText: '', untrackedText: null, exists: () => true })).toMatchObject({ ok: false })
  })
})

describe('scripts/verify-quick-hooks-lint.mjs', () => {
  const LIB = ['scripts/verify-quick-hooks-lint.mjs', 'scripts/lib/quick-hooks-lint.mjs', 'scripts/lib/quick-git-changes.mjs']
  // A git hook (or an exec step in a linked worktree) exports GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE, which would point the scratch
  // repo's `add -A` / `commit` / `update-ref` at the REAL repository (as scripts/__tests__/sql-arms-deps.test.ts): strip them.
  const cleanEnv = () => {
    const env = { ...process.env }
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[k]
    return env
  }
  // Throws on a non-zero exit (as verify-steps.test.ts), so a failed setup step is not a puzzling assertion miss later.
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
  const scratchDirs: string[] = []
  afterEach(() => {
    for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  // A scratch repo holding a copy of the script (it works from the repo root derived from its own location); no run-heavy.mjs, so a
  // pass that reaches eslint exits non-zero, which is fine: the tests read what it decided from the output.
  const scratchRepo = (withOriginMain: boolean) => {
    const dir = mkdtempSync(resolve(tmpdir(), 'qhl-'))
    scratchDirs.push(dir)
    git(dir, 'init', '-q', '-b', 'main')
    for (const rel of LIB) {
      mkdirSync(dirname(resolve(dir, rel)), { recursive: true })
      copyFileSync(resolve(ROOT, rel), resolve(dir, rel))
    }
    writeFileSync(resolve(dir, 'README.md'), 'x')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'base')
    if (withOriginMain) git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    return dir
  }
  const run = (dir: string, cwd = dir) => spawnSync(process.execPath, [resolve(dir, 'scripts/verify-quick-hooks-lint.mjs')], { cwd, encoding: 'utf8', env: cleanEnv() })
  const commitFile = (dir: string, rel: string) => {
    mkdirSync(dirname(resolve(dir, rel)), { recursive: true })
    writeFileSync(resolve(dir, rel), 'export {}')
    git(dir, 'add', rel)
    git(dir, 'commit', '-q', '-m', rel)
  }

  it('exits 1 with the fetch hint when origin/main is unknown (run in an empty repo)', () => {
    const dir = scratchRepo(false)
    const r = run(dir)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('git fetch origin main')
  })

  it('works from the repo root even when started in a subdirectory (never a green skip)', () => {
    const dir = scratchRepo(true)
    commitFile(dir, 'lib/a.ts')
    const r = run(dir, resolve(dir, 'lib'))
    expect(r.stdout).toContain('eslint on 1 changed file(s)')
    expect(r.stdout).not.toContain('skipped')
  })

  it('lints a committed non-ASCII path instead of skipping it', () => {
    const dir = scratchRepo(true)
    commitFile(dir, 'app/caf\u00e9.tsx')
    expect(run(dir).stdout).toContain('eslint on 1 changed file(s)')
  })

  it('goes whole-tree when a trigger file was moved to a non-trigger path (git must list the old path as a deletion)', () => {
    const dir = scratchRepo(false)
    commitFile(dir, 'eslint-suppressions.json')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    mkdirSync(resolve(dir, 'config'), { recursive: true })
    renameSync(resolve(dir, 'eslint-suppressions.json'), resolve(dir, 'config/eslint-suppressions.json'))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'move suppressions')
    const r = run(dir)
    expect(r.stdout).toContain('linting the whole tree')
    expect(r.stdout).not.toContain('skipped')
  })

  it('goes whole-tree when eslint-suppressions.json changed', () => {
    const dir = scratchRepo(true)
    commitFile(dir, 'eslint-suppressions.json')
    const r = run(dir)
    expect(r.stdout).toContain('linting the whole tree')
    expect(r.stdout).not.toContain('skipped')
  })
})
