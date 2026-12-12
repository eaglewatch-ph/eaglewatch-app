// scripts/ci-changed-files.mjs: the complete changed-file list the required workflows decide on, for a pull request
// (`--pr`), a pair of shas (`--git`, what a merge_group run uses: the queue commit against merge_group.base_sha) and the
// compare API (`--compare`). One path per line, exit 0, and `__ALL__` for every shape that is not a complete list:
// a caller then treats the change as "everything" and runs everything. Never an empty list on an error — "nothing
// changed" is the one wrong answer here (Fable F12: a failed fetch of merge_group.base_sha must not read as clean).
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { ALL, changedFilesCompare, changedFilesGit, changedFilesPr, runCli } from '../ci-changed-files.mjs'

const ROOT = resolve(__dirname, '..', '..')

type Row = { filename: string; previous_filename?: string }
const rows = (n: number, from = 0): Row[] => Array.from({ length: n }, (_, i) => ({ filename: `src/f${from + i}.ts` }))
const page = (r: Row[]) => ({ status: 0, stdout: JSON.stringify(r) })

describe('--git BASE HEAD', () => {
  it('lists the files git diff names, one per entry', () => {
    const calls: string[][] = []
    const git = (args: string[]) => {
      calls.push(args)
      return { status: 0, stdout: 'a.ts\0docs/b.md\0' }
    }
    expect(changedFilesGit('aaa', 'bbb', { git })).toEqual(['a.ts', 'docs/b.md'])
    // no rename detection: a rename must list both paths
    expect(calls[0]).toEqual(expect.arrayContaining(['diff', '--no-renames', '--name-only', 'aaa', 'bbb']))
  })

  it('an empty diff is an empty list (git answered, nothing changed)', () => {
    expect(changedFilesGit('aaa', 'bbb', { git: () => ({ status: 0, stdout: '' }) })).toEqual([])
  })

  it('a non-zero exit is __ALL__', () => {
    expect(changedFilesGit('aaa', 'bbb', { git: () => ({ status: 128, stdout: '' }) })).toBe(ALL)
  })

  it('a runner that could not start git (no status) is __ALL__', () => {
    expect(changedFilesGit('aaa', 'bbb', { git: () => ({ status: null, stdout: '' }) })).toBe(ALL)
    expect(changedFilesGit('aaa', 'bbb', { git: () => { throw new Error('ENOENT') } })).toBe(ALL)
  })

  it('refuses a missing or option-shaped sha instead of passing it to git', () => {
    const git = () => ({ status: 0, stdout: 'a.ts\0' })
    expect(changedFilesGit('', 'bbb', { git })).toBe(ALL)
    expect(changedFilesGit('aaa', undefined as unknown as string, { git })).toBe(ALL)
    expect(changedFilesGit('--output=/tmp/x', 'bbb', { git })).toBe(ALL)
  })

  it('a path with a newline cannot be one line of output, so it is __ALL__', () => {
    expect(changedFilesGit('aaa', 'bbb', { git: () => ({ status: 0, stdout: 'a\nb.ts\0' }) })).toBe(ALL)
  })

  describe('against a real repository', () => {
    const sh = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
      return r.stdout.trim()
    }
    const withRepo = (fn: (dir: string, base: string, head: string) => void) => {
      const dir = mkdtempSync(join(tmpdir(), 'ci-changed-files-'))
      try {
        sh(dir, 'init', '-q', '-b', 'main')
        writeFileSync(join(dir, 'x.ts'), 'export const x = 1\nexport const y = 2\nexport const z = 3\nexport const w = 4\n')
        sh(dir, 'add', 'x.ts')
        sh(dir, 'commit', '-q', '-m', 'base')
        const base = sh(dir, 'rev-parse', 'HEAD')
        sh(dir, 'mv', 'x.ts', 'x-renamed.md')
        sh(dir, 'commit', '-q', '-am', 'rename')
        fn(dir, base, sh(dir, 'rev-parse', 'HEAD'))
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('a rename app/x.ts -> docs/x.md lists BOTH paths', () => {
      withRepo((dir, base, head) => {
        const git = (args: string[]) => {
          const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
          return { status: r.status, stdout: r.stdout }
        }
        const files = changedFilesGit(base, head, { git })
        expect(Array.isArray(files)).toBe(true)
        expect([...(files as string[])].sort()).toEqual(['x-renamed.md', 'x.ts'])
      })
    })

    it('an unreachable BASE (object not in the repository) is __ALL__', () => {
      withRepo((dir, _base, head) => {
        const git = (args: string[]) => {
          const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
          return { status: r.status, stdout: r.stdout }
        }
        expect(changedFilesGit('0'.repeat(40), head, { git })).toBe(ALL)
      })
    })
  })
})

describe('--compare BASE HEAD', () => {
  const compare = (files: Row[] | undefined, status = 0) => () => ({ status, stdout: JSON.stringify(files === undefined ? {} : { files }) })

  it('299 entries -> 299 paths', () => {
    const out = changedFilesCompare('b', 'h', { gh: compare(rows(299)), repo: 'o/r' })
    expect(out).toHaveLength(299)
  })

  it('exactly 300 entries (the endpoint stops there) -> __ALL__', () => {
    expect(changedFilesCompare('b', 'h', { gh: compare(rows(300)), repo: 'o/r' })).toBe(ALL)
  })

  it('a rename lists both paths', () => {
    const out = changedFilesCompare('b', 'h', { gh: compare([{ filename: 'docs/x.md', previous_filename: 'app/x.ts' }]), repo: 'o/r' })
    expect(out).toEqual(['docs/x.md', 'app/x.ts'])
  })

  it('a gh error, a missing files list or unparseable output -> __ALL__', () => {
    expect(changedFilesCompare('b', 'h', { gh: compare(rows(2), 1), repo: 'o/r' })).toBe(ALL)
    expect(changedFilesCompare('b', 'h', { gh: compare(undefined), repo: 'o/r' })).toBe(ALL)
    expect(changedFilesCompare('b', 'h', { gh: () => ({ status: 0, stdout: 'not json' }), repo: 'o/r' })).toBe(ALL)
    expect(changedFilesCompare('b', 'h', { gh: () => { throw new Error('boom') }, repo: 'o/r' })).toBe(ALL)
  })

  it('no repository to ask -> __ALL__', () => {
    expect(changedFilesCompare('b', 'h', { gh: compare(rows(2)), repo: '' })).toBe(ALL)
  })
})

describe('--pr N', () => {
  it('pages through 2 pages (100 + 5 files)', () => {
    const urls: string[] = []
    const gh = (args: string[]) => {
      const url = args.find((a) => a.includes('pulls/')) ?? ''
      urls.push(url)
      return url.endsWith('&page=1') ? page(rows(100)) : page(rows(5, 100))
    }
    const out = changedFilesPr(7, { gh, repo: 'o/r' })
    expect(out).toHaveLength(105)
    expect(urls).toHaveLength(2)
    expect(urls[0]).toContain('repos/o/r/pulls/7/files')
    expect(urls[1]).toContain('page=2')
  })

  it('a rename app/x.ts -> docs/x.md lists both paths', () => {
    const gh = () => page([{ filename: 'docs/x.md', previous_filename: 'app/x.ts' }])
    expect(changedFilesPr(7, { gh, repo: 'o/r' })).toEqual(['docs/x.md', 'app/x.ts'])
  })

  it('3000 files (the endpoint stops there) -> __ALL__', () => {
    const gh = (args: string[]) => {
      const n = Number(/&page=(\d+)/.exec(args.join(' '))?.[1] ?? '1')
      return page(rows(100, (n - 1) * 100))
    }
    expect(changedFilesPr(7, { gh, repo: 'o/r' })).toBe(ALL)
  })

  it('a gh error on any page -> __ALL__, not the pages read so far', () => {
    const gh = (args: string[]) => (args.join(' ').endsWith('&page=2') ? { status: 1, stdout: '' } : page(rows(100)))
    expect(changedFilesPr(7, { gh, repo: 'o/r' })).toBe(ALL)
  })

  it('unparseable output or a non-array page -> __ALL__', () => {
    expect(changedFilesPr(7, { gh: () => ({ status: 0, stdout: '<html>' }), repo: 'o/r' })).toBe(ALL)
    expect(changedFilesPr(7, { gh: () => ({ status: 0, stdout: '{"message":"Not Found"}' }), repo: 'o/r' })).toBe(ALL)
  })

  it('a bad PR number or no repository -> __ALL__', () => {
    expect(changedFilesPr('x' as unknown as number, { gh: () => page([]), repo: 'o/r' })).toBe(ALL)
    expect(changedFilesPr(7, { gh: () => page([]), repo: '' })).toBe(ALL)
  })
})

describe('runCli', () => {
  const deps = { gh: () => page(rows(2)), git: () => ({ status: 0, stdout: 'a.ts\0' }), repo: 'o/r' }

  it('prints one path per line', () => {
    expect(runCli(['--git', 'a', 'b'], deps)).toBe('a.ts\n')
    expect(runCli(['--pr', '3'], deps)).toBe('src/f0.ts\nsrc/f1.ts\n')
  })

  it('prints __ALL__ for usage errors, an unknown mode or missing arguments', () => {
    expect(runCli([], deps)).toBe('__ALL__\n')
    expect(runCli(['--bogus'], deps)).toBe('__ALL__\n')
    expect(runCli(['--git', 'a'], deps)).toBe('__ALL__\n')
    expect(runCli(['--pr'], deps)).toBe('__ALL__\n')
  })

  it('a runner that throws still prints __ALL__', () => {
    expect(runCli(['--git', 'a', 'b'], { ...deps, git: () => { throw new Error('x') } })).toBe('__ALL__\n')
  })

  it('an empty list prints nothing (no blank line)', () => {
    expect(runCli(['--git', 'a', 'b'], { ...deps, git: () => ({ status: 0, stdout: '' }) })).toBe('')
  })
})

describe('the CLI process', () => {
  it('exits 0 and prints __ALL__ when git cannot resolve the shas', () => {
    const r = spawnSync(process.execPath, ['scripts/ci-changed-files.mjs', '--git', '0'.repeat(40), '1'.repeat(40)], {
      cwd: ROOT,
      encoding: 'utf8',
    })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('__ALL__\n')
  })

  it('exits 0 with __ALL__ on no arguments', () => {
    const r = spawnSync(process.execPath, ['scripts/ci-changed-files.mjs'], { cwd: ROOT, encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('__ALL__\n')
  })
})

// ── the workflows that use it ────────────────────────────────────────────────────────────────────────────────────
// checks.yml and static-guards.yml run on `merge_group` too: the merge queue asks for the same required checks
// (`Typecheck + Vitest`, `Static guards`) on its temporary commit, and a required check that never reports there
// leaves every queued PR waiting forever. These read the real files.

type Wf = {
  on: Record<string, unknown>
  concurrency?: { group?: string }
  jobs: Record<string, { name?: string; if?: string; steps?: { name?: string; id?: string; if?: string; uses?: string; env?: Record<string, string> }[] }>
}
const wf = (f: string) => parseYaml(readFileSync(join(ROOT, '.github/workflows', f), 'utf8')) as Wf

describe('checks.yml and static-guards.yml on merge_group', () => {
  const checks = wf('checks.yml')
  const guards = wf('static-guards.yml')

  it('both listen for merge_group checks_requested', () => {
    expect(checks.on.merge_group).toEqual({ types: ['checks_requested'] })
    expect(guards.on.merge_group).toEqual({ types: ['checks_requested'] })
  })

  it('the two required jobs report on merge_group under their existing names', () => {
    expect(checks.jobs.checks.name).toBe('Typecheck + Vitest')
    expect(checks.jobs.checks.if).toContain("github.event_name == 'merge_group'")
    expect(checks.jobs.unit.if).toContain("github.event_name == 'merge_group'")
    expect(guards.jobs.guards.name).toBe('Static guards')
    // no `if:` at all: it runs on every event
    expect(guards.jobs.guards.if).toBeUndefined()
  })

  it('the tripwires and clear steps stay main-only (a queue ref is never refs/heads/main, and not a schedule)', () => {
    expect(checks.jobs.tripwire.if).toContain("github.event_name == 'schedule'")
    expect(checks.jobs.tripwire.if).not.toContain('merge_group')
    const clearStep = checks.jobs.checks.steps!.find((s) => s.name === 'Clear the broken-main issue')!
    expect(clearStep.if).toContain("github.event_name == 'schedule'")
    expect(guards.jobs.tripwire.if).toContain("github.ref == 'refs/heads/main'")
    const clearGuards = guards.jobs.guards.steps!.find((s) => s.name === 'Clear the broken-main issue')!
    expect(clearGuards.if).toContain("github.ref == 'refs/heads/main'")
  })

  it('the pull_request-only classifier checkout is still PR-only, and the merge_group one reads the DEFAULT branch', () => {
    const steps = checks.jobs.unit.steps!
    const pr = steps.find((s) => s.name === "Check out the base branch's docs-only classifier")!
    expect(pr.if).toBe("github.event_name == 'pull_request'")
    const mq = steps.find((s) => s.name?.startsWith("Check out the default branch's docs-only classifier"))!
    expect(mq.if).toBe("github.event_name == 'merge_group'")
    const text = readFileSync(join(ROOT, '.github/workflows/checks.yml'), 'utf8')
    expect(text).toContain('ref: ${{ github.event.repository.default_branch }}')
    expect(text).toContain('ref: ${{ github.event.merge_group.head_sha }}')
  })

  it('nothing is keyed by the queue ref (github.ref is not unique per queue commit)', () => {
    for (const f of ['checks.yml', 'static-guards.yml']) {
      const code = readFileSync(join(ROOT, '.github/workflows', f), 'utf8')
        .split('\n')
        .filter((l) => !/^\s*#/.test(l))
        .join('\n')
      expect(code, f).not.toMatch(/(cache|key|name)[^\n]*github\.ref\b(?!\s*==)/)
    }
  })
})

describe('checks.yml decide step on merge_group, executed under bash', () => {
  // The real `run:` block of the decide step, with the real classifier and ci-changed-files.mjs copied to
  // `.base-classifier/`, and a real two-commit repo as `.queue-src/` (base -> head).
  function decideScript(): string {
    const lines = readFileSync(join(ROOT, '.github/workflows/checks.yml'), 'utf8').split('\n')
    const at = lines.findIndex((l) => l.trim() === '- id: decide')
    const runAt = lines.findIndex((l, i) => i > at && /^\s{8}run: \|\s*$/.test(l))
    const out: string[] = []
    for (let i = runAt + 1; i < lines.length; i++) {
      if (lines[i].trim() !== '' && !lines[i].startsWith(' '.repeat(10))) break
      out.push(lines[i].slice(10))
    }
    return out.join('\n')
  }
  const script = decideScript()
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }

  function decide(opts: { change: (dir: string) => void; classifier?: boolean; base?: string }) {
    const dir = mkdtempSync(join(tmpdir(), 'decide-mq-'))
    try {
      if (opts.classifier !== false) {
        mkdirSync(join(dir, '.base-classifier/scripts/lib'), { recursive: true })
        for (const f of ['scripts/ci-docs-only.mjs', 'scripts/ci-changed-files.mjs', 'scripts/lib/expected-checks.mjs']) {
          copyFileSync(join(ROOT, f), join(dir, '.base-classifier', f))
        }
      }
      const src = join(dir, '.queue-src')
      mkdirSync(src)
      git(src, 'init', '-q', '-b', 'main')
      mkdirSync(join(src, 'docs'))
      writeFileSync(join(src, 'docs/a.md'), 'a\n')
      writeFileSync(join(src, 'app.ts'), 'x\n')
      git(src, 'add', '.')
      git(src, 'commit', '-q', '-m', 'base')
      const base = git(src, 'rev-parse', 'HEAD')
      opts.change(src)
      git(src, 'add', '-A')
      git(src, 'commit', '-q', '--allow-empty', '-m', 'head')
      const head = git(src, 'rev-parse', 'HEAD')
      const output = join(dir, 'output')
      writeFileSync(output, '')
      writeFileSync(join(dir, 'summary'), '')
      const r = spawnSync('bash', ['-c', script], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(dir, 'summary'),
          GH_TOKEN: 'x',
          REPO: 'o/r',
          EVENT_NAME: 'merge_group',
          PR_NUMBER: '',
          CHANGED_FILES: '',
          BASE_SHA: opts.base ?? base,
          HEAD_SHA: head,
        },
      })
      return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), output: readFileSync(output, 'utf8').trim() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('a docs-only queue commit answers run=false', () => {
    const r = decide({ change: (d) => writeFileSync(join(d, 'docs/a.md'), 'b\n') })
    expect(r.code).toBe(0)
    expect(r.output).toBe('run=false')
    expect(r.out).toMatch(/Merge group [0-9a-f]{40} is docs-only/)
  })

  it('a queue commit that touches code answers run=true', () => {
    const r = decide({ change: (d) => writeFileSync(join(d, 'app.ts'), 'y\n') })
    expect(r.output).toBe('run=true')
  })

  it('a rename out of code into docs answers run=true (the old path counts)', () => {
    const r = decide({ change: (d) => git(d, 'mv', 'app.ts', 'docs/app.md') })
    expect(r.output).toBe('run=true')
  })

  it('an unreachable base sha answers run=true, never "nothing changed"', () => {
    const r = decide({ change: (d) => writeFileSync(join(d, 'docs/a.md'), 'b\n'), base: '0'.repeat(40) })
    expect(r.code).toBe(0)
    expect(r.output).toBe('run=true')
  })

  it('an empty diff answers run=true (nothing to judge is not docs-only)', () => {
    expect(decide({ change: () => {} }).output).toBe('run=true')
  })

  it('no ci-changed-files.mjs on the default branch yet answers run=true', () => {
    expect(decide({ change: (d) => writeFileSync(join(d, 'docs/a.md'), 'b\n'), classifier: false }).output).toBe('run=true')
  })
})
