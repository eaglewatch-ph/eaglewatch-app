import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it, expect } from 'vitest'
import {
  backupFileName,
  classifyLsof,
  classifyNextServers,
  compareStackToMain,
  computeMigrationPlan,
  formatCheckResult,
  needsTempWorktree,
  parseCatchUpArgs,
  parseMainMigrationVersions,
  configUsesE2eCi,
  findNextServers,
  findPlaywrightTests,
  foreignConnections,
  parseLsofCwd,
  parseMigrationList,
  parseNextProcesses,
  selectBackupsToDelete,
  tempWorktreeChildArgs,
} from '../lib/e2e-ci-catch-up.mjs'

const line = (migrations: { local?: string; remote?: string }[]) => JSON.stringify({ migrations })

describe('parseMigrationList', () => {
  it('takes the JSON line from among status and banner lines', () => {
    const out = [
      'Connecting to local database...',
      line([{ local: '20260101000000', remote: '20260101000000' }, { local: '20260102000000', remote: '' }]),
      'A new version of Supabase CLI is available: v3.0.0',
      'We recommend updating regularly',
    ].join('\n')
    expect(parseMigrationList(out)).toEqual([
      { local: '20260101000000', remote: '20260101000000' },
      { local: '20260102000000', remote: '' },
    ])
  })

  it('parses pretty-printed multi-line JSON after a banner line and before a trailing one', () => {
    const out = [
      'Connecting to local database...',
      JSON.stringify({ migrations: [{ local: '20260101000000', remote: '20260101000000' }, { local: '20260102000000', remote: '' }] }, null, 2),
      'A new version of Supabase CLI is available: v3.0.0',
    ].join('\n')
    expect(out.split('\n').length).toBeGreaterThan(8)
    expect(parseMigrationList(out)).toEqual([
      { local: '20260101000000', remote: '20260101000000' },
      { local: '20260102000000', remote: '' },
    ])
  })

  it('treats a missing remote or local key as empty', () => {
    expect(parseMigrationList(line([{ local: 'a' }, { remote: 'b' }]))).toEqual([
      { local: 'a', remote: '' },
      { local: '', remote: 'b' },
    ])
  })

  it('throws when there is no JSON line, it is malformed, or it has no migrations array', () => {
    expect(() => parseMigrationList('Connecting...\nno json here')).toThrow(/no JSON line/)
    expect(() => parseMigrationList('{"migrations":[')).toThrow(/malformed/)
    expect(() => parseMigrationList('{"other":1}')).toThrow(/migrations/)
  })
})

describe('computeMigrationPlan', () => {
  it('splits applied, pending and db-only, and flags out-of-order pending', () => {
    const plan = computeMigrationPlan([
      { local: '20260101000000', remote: '20260101000000' },
      { local: '20260103000000', remote: '20260103000000' },
      { local: '20260102000000', remote: '' }, // older than the newest applied
      { local: '20260105000000', remote: '' },
      { local: '', remote: '20260104000000' },
    ])
    expect(plan.applied).toEqual(['20260101000000', '20260103000000'])
    expect(plan.pending).toEqual(['20260102000000', '20260105000000'])
    expect(plan.dbOnly).toEqual(['20260104000000'])
    expect(plan.newestApplied).toBe('20260104000000')
    expect(plan.outOfOrder).toEqual(['20260102000000'])
  })

  it('reports nothing pending for a stack that is up to date', () => {
    const plan = computeMigrationPlan([{ local: '1', remote: '1' }, { local: '2', remote: '2' }])
    expect(plan.pending).toEqual([])
    expect(plan.dbOnly).toEqual([])
    expect(plan.outOfOrder).toEqual([])
  })

  it('has no out-of-order versions when only newer ones are pending', () => {
    const plan = computeMigrationPlan([{ local: '20260101000000', remote: '20260101000000' }, { local: '20260109000000', remote: '' }])
    expect(plan.pending).toEqual(['20260109000000'])
    expect(plan.outOfOrder).toEqual([])
  })
})

describe('foreignConnections', () => {
  const row = (o: Record<string, unknown>) => ({ pid: 1, application_name: '', usename: 'postgres', client_addr: '', ...o })

  it('ignores the stack own realtime, PostgREST and internal service connections', () => {
    const rows = [
      row({ pid: 10, application_name: 'supabase_mt_realtime', usename: 'supabase_admin', client_addr: '192.168.107.5/32' }),
      row({ pid: 11, application_name: 'cluster_node_realtime@127.0.0.1', usename: 'supabase_admin', client_addr: '192.168.107.5/32' }),
      row({ pid: 12, application_name: 'PostgREST 16.3', usename: 'authenticator', client_addr: '192.168.107.7/32' }),
      row({ pid: 13, application_name: '', usename: 'supabase_storage_admin', client_addr: '192.168.107.3/32' }),
    ]
    expect(foreignConnections(rows, 999)).toEqual([])
  })

  it('excludes our own pid but reports other clients', () => {
    const own = row({ pid: 100, application_name: 'psql' })
    const other = row({ pid: 101, application_name: 'psql' })
    expect(foreignConnections([own, other], 100)).toEqual([other])
  })

  it('treats named non-stack apps and unnamed postgres/test-role connections as busy', () => {
    const rows = [
      row({ pid: 20, application_name: 'node-postgres', usename: 'postgres', client_addr: '192.168.107.1/32' }),
      row({ pid: 21, application_name: '', usename: 'postgres', client_addr: '192.168.107.1/32' }),
      row({ pid: 22, application_name: '', usename: 'supabase_storage_admin', client_addr: '' }), // local socket, not the stack network
      row({ pid: 23, application_name: 'PostgREST-lookalike', usename: 'postgres' }),
      row({ pid: 24, application_name: 'supabase_mt_realtime_extra', usename: 'postgres' }),
    ]
    expect(foreignConnections(rows, 999).map((r: { pid: number }) => r.pid)).toEqual([20, 21, 22, 23, 24])
  })
})

describe('backup names and pruning', () => {
  it('names a backup by its UTC timestamp', () => {
    expect(backupFileName(new Date(Date.UTC(2026, 10, 4, 9, 5, 7)))).toBe('e2e-ci-20261104T090507.sql')
  })

  it('keeps the newest 3 and selects older matching dumps for deletion', () => {
    const files = [
      'e2e-ci-20261101T000000.sql',
      'e2e-ci-20261104T000000.sql',
      'e2e-ci-20261102T000000.sql',
      'e2e-ci-20261103T000000.sql',
      'e2e-ci-20261031T000000.sql',
    ]
    expect(selectBackupsToDelete(files)).toEqual(['e2e-ci-20261031T000000.sql', 'e2e-ci-20261101T000000.sql'])
  })

  it('never selects names that do not match the pattern', () => {
    const files = [
      'notes.txt',
      'e2e-ci-latest.sql',
      'e2e-ci-20261101T000000.sql.bak',
      'other-20261101T000000.sql',
      'e2e-ci-20261101T000000.sql',
    ]
    expect(selectBackupsToDelete(files)).toEqual([])
    expect(selectBackupsToDelete(files, 0)).toEqual(['e2e-ci-20261101T000000.sql'])
  })

  it('deletes nothing when there are 3 or fewer', () => {
    expect(selectBackupsToDelete(['e2e-ci-20261101T000000.sql', 'e2e-ci-20261102T000000.sql'])).toEqual([])
  })
})

describe('findPlaywrightTests', () => {
  it('finds a running playwright test and ignores unrelated processes', () => {
    const ps = [
      '/sbin/launchd',
      'node /repo/node_modules/.bin/playwright test e2e/clock.spec.ts',
      'node /repo/node_modules/@playwright/test/cli.js test --project=chromium',
      'npx playwright test',
      'vim playwright.config.ts',
      'node scripts/e2e-ci-catch-up.mjs --dry-run',
      'grep playwright test',
    ].join('\n')
    expect(findPlaywrightTests(ps)).toEqual([
      'node /repo/node_modules/.bin/playwright test e2e/clock.spec.ts',
      'node /repo/node_modules/@playwright/test/cli.js test --project=chromium',
      'npx playwright test',
      'grep playwright test',
    ])
  })
})

describe('findNextServers', () => {
  it('finds next dev / next start / next-server on any port', () => {
    const ps = [
      'node /repo/node_modules/.bin/next dev -p 3001',
      'node /repo/node_modules/next/dist/bin/next dev --turbopack',
      'next dev',
      'next start -p 4000',
      'next-server (v16.0.0)',
      '/usr/bin/node /repo/node_modules/.bin/next-server',
    ].join('\n')
    expect(findNextServers(ps)).toHaveLength(6)
  })

  it('ignores grep next, nextcloud, next build and unrelated lines', () => {
    const ps = [
      'grep next',
      '/opt/nextcloud/bin/nextcloud --serve',
      'node /repo/node_modules/.bin/next build',
      'vim next.config.ts',
      'npm run dev',
      '/sbin/launchd',
    ].join('\n')
    expect(findNextServers(ps)).toEqual([])
  })
})

describe('parseNextProcesses', () => {
  it('returns pid and command for next servers and skips lines without a pid', () => {
    const ps = [
      '  101 node /repo/node_modules/.bin/next dev -p 3000',
      '102 next-server (v16.0.0)',
      '103 grep next',
      '104 /sbin/launchd',
      'next dev',
    ].join('\n')
    expect(parseNextProcesses(ps)).toEqual([
      { pid: 101, command: 'node /repo/node_modules/.bin/next dev -p 3000' },
      { pid: 102, command: 'next-server (v16.0.0)' },
    ])
  })
})

describe('parseLsofCwd', () => {
  it('reads the n line from -Fn output and returns null when lsof failed or printed none', () => {
    expect(parseLsofCwd({ status: 0, stdout: 'p123\nfcwd\nn/Users/x/DRMed\n' })).toBe('/Users/x/DRMed')
    expect(parseLsofCwd({ status: 1, stdout: '' })).toBeNull()
    expect(parseLsofCwd({ status: 0, stdout: 'p123\nfcwd\n' })).toBeNull()
    expect(parseLsofCwd({ error: new Error('ENOENT'), status: null, stdout: '' })).toBeNull()
  })
})

describe('classifyNextServers', () => {
  const roots = ['/Users/x/Claude/eaglewatch']
  const p = (pid: number, cwd: string | null) => ({ pid, command: 'next dev', cwd })

  it('counts a server inside the repo container (incl. worktrees) as busy', () => {
    const r = classifyNextServers([p(1, '/Users/x/Claude/eaglewatch'), p(2, '/Users/x/Claude/eaglewatch/.worktrees/foo')], roots)
    expect(r.busy.map((x: { pid: number }) => x.pid)).toEqual([1, 2])
    expect(r.ignored).toEqual([])
  })

  it('ignores a server running from another app, including a sibling dir that shares the name prefix', () => {
    const r = classifyNextServers([p(3, '/Users/x/Claude/DRMed'), p(4, '/Users/x/Claude/eaglewatch-other')], roots)
    expect(r.busy).toEqual([])
    expect(r.ignored.map((x: { pid: number }) => x.pid)).toEqual([3, 4])
  })

  it('counts a server whose cwd could not be resolved as busy (fails closed)', () => {
    const r = classifyNextServers([p(5, null), p(6, '')], roots)
    expect(r.busy.map((x: { pid: number }) => x.pid)).toEqual([5, 6])
    expect(r.ignored).toEqual([])
  })

  it('counts an outside server whose config points at e2e-ci as busy, with a reason', () => {
    const r = classifyNextServers([{ ...p(7, '/Users/x/other-clone'), usesE2eCi: true }], roots)
    expect(r.busy.map((x: { pid: number }) => x.pid)).toEqual([7])
    expect(r.busy[0].reason).toMatch(/e2e-ci/)
    expect(r.ignored).toEqual([])
  })

  it('ignores an outside server with another project_id, no config, or an unreadable one', () => {
    const r = classifyNextServers(
      [{ ...p(8, '/Users/x/Claude/DRMed'), usesE2eCi: false }, p(9, '/Users/x/nowhere')],
      roots,
    )
    expect(r.busy).toEqual([])
    expect(r.ignored.map((x: { pid: number }) => x.pid)).toEqual([8, 9])
  })

  it('says "inside this repo" for an in-repo server even when its config points at e2e-ci', () => {
    const r = classifyNextServers([{ ...p(10, '/Users/x/Claude/eaglewatch/.worktrees/a'), usesE2eCi: true }], roots)
    expect(r.busy[0].reason).toMatch(/inside this repo/)
  })
})

describe('configUsesE2eCi', () => {
  it('matches project_id = "e2e-ci" on its own line', () => {
    expect(configUsesE2eCi('# comment\nproject_id = "e2e-ci"\n[api]\nport = 55321\n')).toBe(true)
    expect(configUsesE2eCi('project_id="e2e-ci"')).toBe(true)
  })

  it('does not match another id, a lookalike, a commented line or empty text', () => {
    expect(configUsesE2eCi('project_id = "DRMed"\n')).toBe(false)
    expect(configUsesE2eCi('project_id = "e2e-ci-2"\n')).toBe(false)
    expect(configUsesE2eCi('# project_id = "e2e-ci"\n')).toBe(false)
    expect(configUsesE2eCi('')).toBe(false)
    expect(configUsesE2eCi(undefined)).toBe(false)
  })
})

describe('classifyLsof', () => {
  it('treats exit 1 with no output as idle (lsof signals no match that way)', () => {
    expect(classifyLsof({ status: 1, stdout: '', stderr: '' }).state).toBe('idle')
    expect(classifyLsof({ status: 0, stdout: '', stderr: '' }).state).toBe('idle')
  })

  it('reports a listener as busy', () => {
    const r = classifyLsof({ status: 0, stdout: 'COMMAND PID\nnode 123 u 20u IPv4 TCP *:4000 (LISTEN)\n', stderr: '' })
    expect(r.state).toBe('busy')
    expect(r.detail).toContain('node 123')
  })

  it('ignores the routine macOS can\'t-stat warnings but not other stderr', () => {
    const warn =
      "lsof: WARNING: can't stat() apfs file system /Volumes/com.apple.TimeMachine.localsnapshots/Backups.backupdb/Mac/2026\n" +
      '      Output information may be incomplete.\n' +
      '      assuming "dev=32000008" from mount table\n'
    expect(classifyLsof({ status: 1, stdout: '', stderr: warn }).state).toBe('idle')
    expect(classifyLsof({ status: 0, stdout: 'COMMAND PID\nnode 1', stderr: warn }).state).toBe('busy')
    expect(classifyLsof({ status: 1, stdout: '', stderr: warn + 'lsof: status error on x: Permission denied\n' }).state).toBe('unknown')
  })

  it('is unknown (so the caller refuses) on spawn error, stderr output or an odd exit code', () => {
    expect(classifyLsof({ error: new Error('ENOENT'), status: null, stdout: '', stderr: '' }).state).toBe('unknown')
    expect(classifyLsof({ status: 1, stdout: '', stderr: 'lsof: WARNING: cannot stat fuse' }).state).toBe('unknown')
    expect(classifyLsof({ status: 2, stdout: '', stderr: '' }).state).toBe('unknown')
    expect(classifyLsof({ status: 0, stdout: 'COMMAND PID\nnode 1', stderr: 'oops' }).state).toBe('unknown')
  })
})



describe('parseMainMigrationVersions', () => {
  it('extracts sorted versions from ls-tree paths and ignores non-migration files', () => {
    const out = [
      'supabase/migrations/20260102000000_b.sql',
      'supabase/migrations/20260101000000_a.sql',
      'supabase/migrations/README.md',
      'supabase/migrations/.gitkeep',
      'supabase/migrations/20260101000000_dupe.sql',
      '',
    ].join('\n')
    expect(parseMainMigrationVersions(out)).toEqual(['20260101000000', '20260102000000'])
  })
  it('returns [] for empty output', () => {
    expect(parseMainMigrationVersions('')).toEqual([])
  })
})

describe('compareStackToMain', () => {
  const main = ['20260101000000', '20260102000000', '20260103000000']
  const [v1, v2, v3] = main
  it('is empty when the stack has everything on main', () => {
    expect(compareStackToMain({ applied: main, mainVersions: main, localVersions: main })).toEqual({ behindMain: [], branchOnly: [] })
  })
  it('lists main migrations the stack lacks, even when this checkout is behind main', () => {
    expect(compareStackToMain({ applied: [v1], mainVersions: main, localVersions: [v1] })).toEqual({ behindMain: [v2, v3], branchOnly: [] })
  })
  it('lists branch-only migrations (not on main, not applied)', () => {
    expect(compareStackToMain({ applied: main, mainVersions: main, localVersions: [...main, '20260201000000'] })).toEqual({
      behindMain: [],
      branchOnly: ['20260201000000'],
    })
  })
  it('does not call a migration branch-only once the stack has it, and ignores stack-only versions', () => {
    expect(
      compareStackToMain({
        applied: [...main, '20260201000000', '20260301000000'],
        mainVersions: main,
        localVersions: [...main, '20260201000000'],
      }),
    ).toEqual({ behindMain: [], branchOnly: [] })
  })
})

describe('formatCheckResult', () => {
  it('reports up to date with exit 0', () => {
    expect(formatCheckResult({ behindMain: [], branchOnly: [] }, 412)).toEqual({ line: 'e2e-ci: up to date with main (412 migrations)', exitCode: 0 })
  })
  it('reports behind with the fix command and exit 10', () => {
    const r = formatCheckResult({ behindMain: ['a', 'b'], branchOnly: [] }, 5)
    expect(r.exitCode).toBe(10)
    expect(r.line).toBe('e2e-ci is 2 migration(s) behind main — run: npm run db:e2e-ci:catch-up -- --if-behind')
  })
  it('adds the branch-only part; alone it is still exit 10', () => {
    const both = formatCheckResult({ behindMain: ['a'], branchOnly: ['x', 'y'] }, 5)
    expect(both.line).toContain('1 migration(s) behind main')
    expect(both.line).toContain('this branch has 2 migration(s) the stack lacks')
    const only = formatCheckResult({ behindMain: [], branchOnly: ['x'] }, 5)
    expect(only).toEqual({ line: 'e2e-ci: this branch has 1 migration(s) the stack lacks', exitCode: 10 })
  })
  it('notes an offline fetch', () => {
    expect(formatCheckResult({ behindMain: [], branchOnly: [] }, 3, { offline: true }).line).toContain('offline')
  })
})

describe('parseCatchUpArgs', () => {
  const home = '/home/dev'
  const defaultDir = path.join(home, '.cache', 'eaglewatch', 'e2e-ci-backups')
  it('defaults everything off and the backup dir under the home dir', () => {
    expect(parseCatchUpArgs([], home)).toEqual({
      opts: { check: false, ifBehind: false, dryRun: false, allowBusy: false, backupDir: defaultDir },
      error: null,
      help: false,
    })
  })
  it('accepts --if-behind with --dry-run and --allow-busy', () => {
    const { opts, error } = parseCatchUpArgs(['--if-behind', '--dry-run', '--allow-busy'], home)
    expect(error).toBeNull()
    expect(opts).toMatchObject({ ifBehind: true, dryRun: true, allowBusy: true, check: false })
  })
  it('rejects --if-behind combined with --check, in either order', () => {
    for (const argv of [['--if-behind', '--check'], ['--check', '--if-behind']]) {
      expect(parseCatchUpArgs(argv, home).error).toMatch(/--if-behind cannot be combined with --check/)
    }
  })
  it('resolves --backup-dir (both spellings) and reports a missing value or an unknown flag', () => {
    expect(parseCatchUpArgs(['--backup-dir', '/x/y'], home).opts.backupDir).toBe('/x/y')
    expect(parseCatchUpArgs(['--backup-dir=/x/z'], home).opts.backupDir).toBe('/x/z')
    expect(parseCatchUpArgs(['--backup-dir'], home).error).toMatch(/needs a directory/)
    expect(parseCatchUpArgs(['--nope'], home).error).toBe('unknown argument: --nope')
  })
  it('flags --help', () => {
    expect(parseCatchUpArgs(['-h'], home).help).toBe(true)
  })
})

describe('needsTempWorktree', () => {
  it('is false when migrations match origin/main and nothing is untracked', () => {
    expect(needsTempWorktree({ migrationsDiffer: false, untrackedMigrations: [] })).toBe(false)
  })
  it('is true when migrations differ from origin/main', () => {
    expect(needsTempWorktree({ migrationsDiffer: true, untrackedMigrations: [] })).toBe(true)
  })
  it('is true when migration files are untracked, even if tracked ones match', () => {
    expect(needsTempWorktree({ migrationsDiffer: false, untrackedMigrations: ['supabase/migrations/20261105000000_wip.sql'] })).toBe(true)
  })
})

describe('tempWorktreeChildArgs', () => {
  const base = { check: false, ifBehind: true, dryRun: false, allowBusy: false, backupDir: '/b' }
  it('passes the backup dir (resolved, as the child has another cwd) and never --if-behind', () => {
    expect(tempWorktreeChildArgs(base)).toEqual(['--backup-dir', '/b'])
  })
  it('passes --dry-run and --allow-busy through', () => {
    expect(tempWorktreeChildArgs({ ...base, dryRun: true, allowBusy: true })).toEqual(['--dry-run', '--allow-busy', '--backup-dir', '/b'])
  })
})

// CLI only (the guard is configUsesE2eCi, tested above): from a checkout whose config.toml names another stack,
// --check must refuse rather than report that stack as e2e-ci. No fetch or supabase call happens before the refusal.
describe('--check from a non-e2e-ci checkout', () => {
  it('exits 2 with the cannot-tell line', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ci-check-')))
    // A git hook exports GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE, which would point the temp repo (and the script's
    // rev-parse) at the real worktree; strip them as sql-arms-deps.test.ts does.
    const env = { ...process.env }
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[k]
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: dir, env }).status).toBe(0)
      fs.mkdirSync(path.join(dir, 'supabase'))
      fs.writeFileSync(path.join(dir, 'supabase', 'config.toml'), 'project_id = "eaglewatch-private"\n')
      const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'e2e-ci-catch-up.mjs'), '--check'], { cwd: dir, env, encoding: 'utf8' })
      expect(r.status).toBe(2)
      expect(r.stdout.trim()).toBe('e2e-ci: cannot tell if it is behind main (config.toml does not point at e2e-ci)')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('--if-behind usage errors', () => {
  it('exits 2 when combined with --check, before touching git or the stack', () => {
    const env = { ...process.env }
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[k]
    const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'e2e-ci-catch-up.mjs'), '--if-behind', '--check'], { env, encoding: 'utf8' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('--if-behind cannot be combined with --check')
  })
  it('says "cannot tell" (exit 2) from a checkout whose config.toml names another stack', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ci-if-behind-')))
    const env = { ...process.env }
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[k]
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: dir, env }).status).toBe(0)
      fs.mkdirSync(path.join(dir, 'supabase'))
      fs.writeFileSync(path.join(dir, 'supabase', 'config.toml'), 'project_id = "eaglewatch-private"\n')
      const r = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'e2e-ci-catch-up.mjs'), '--if-behind'], { cwd: dir, env, encoding: 'utf8' })
      expect(r.status).toBe(2)
      expect(r.stdout.trim()).toBe('e2e-ci: cannot tell if it is behind main (config.toml does not point at e2e-ci)')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Orchestration of --if-behind end to end, hermetic: a throwaway repo with a bare "origin", stub `supabase`, `docker`,
// `lsof` and `ps` executables first on PATH, and TMPDIR pointed inside the throwaway dir so the script's mkdtemp lands
// there. Nothing here touches the real stack, docker, this machine's processes or this repo's worktrees.
describe('--if-behind orchestration (stubbed supabase, docker, lsof, ps)', () => {
  const scriptsDir = path.resolve(__dirname, '..')
  const cleanup: string[] = []
  afterEach(() => {
    while (cleanup.length) fs.rmSync(cleanup.pop()!, { recursive: true, force: true })
  })

  const ledger = (remote: string[], local: string[]) =>
    JSON.stringify({ migrations: [...new Set([...remote, ...local])].sort().map((v) => ({ local: local.includes(v) ? v : '', remote: remote.includes(v) ? v : '' })) })

  function setup(opts: { remote: string[]; local: string[]; branchMigration?: string }) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ci-orch-')))
    cleanup.push(root)
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete env[k]
    Object.assign(env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' })
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
      expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0)
      return r.stdout
    }
    const bare = path.join(root, 'origin.git')
    const work = path.join(root, 'work')
    fs.mkdirSync(bare)
    git(bare, 'init', '-q', '--bare', '-b', 'main')
    fs.mkdirSync(path.join(work, 'scripts', 'lib'), { recursive: true })
    fs.mkdirSync(path.join(work, 'supabase', 'migrations'), { recursive: true })
    git(work, 'init', '-q', '-b', 'main')
    git(work, 'remote', 'add', 'origin', bare)
    fs.copyFileSync(path.join(scriptsDir, 'e2e-ci-catch-up.mjs'), path.join(work, 'scripts', 'e2e-ci-catch-up.mjs'))
    fs.copyFileSync(path.join(scriptsDir, 'lib', 'e2e-ci-catch-up.mjs'), path.join(work, 'scripts', 'lib', 'e2e-ci-catch-up.mjs'))
    fs.writeFileSync(path.join(work, 'supabase', 'config.toml'), 'project_id = "e2e-ci"\n')
    for (const v of ['20260101000000', '20260102000000', '20260103000000']) {
      fs.writeFileSync(path.join(work, 'supabase', 'migrations', `${v}_m.sql`), 'select 1;\n')
    }
    git(work, 'add', '.')
    git(work, 'commit', '-q', '-m', 'main')
    git(work, 'push', '-q', 'origin', 'main')
    if (opts.branchMigration) {
      fs.writeFileSync(path.join(work, 'supabase', 'migrations', `${opts.branchMigration}_branch.sql`), 'select 2;\n')
      git(work, 'add', '.')
      git(work, 'commit', '-q', '-m', 'branch migration')
    }
    // Stubs: supabase answers `migration list` from a ledger file; docker records its cwd and fails (stack "not running").
    const bin = path.join(root, 'bin')
    const tmp = path.join(root, 'tmp')
    fs.mkdirSync(bin)
    fs.mkdirSync(tmp)
    fs.writeFileSync(path.join(root, 'ledger.json'), ledger(opts.remote, opts.local))
    fs.writeFileSync(path.join(bin, 'supabase'), `#!/bin/sh\ncat "${path.join(root, 'ledger.json')}"\n`, { mode: 0o755 })
    fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\npwd -P > "${path.join(root, 'docker-cwd')}"\nexit 1\n`, { mode: 0o755 })
    // The child's in-use checks run before it refuses: stub them too, so the test never inspects this machine's
    // listeners and processes (lsof exit 1 with no output = nothing listening; ps prints no processes).
    fs.writeFileSync(path.join(bin, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    env.PATH = `${bin}${path.delimiter}${env.PATH}`
    env.TMPDIR = tmp
    const run = () => spawnSync(process.execPath, [path.join(work, 'scripts', 'e2e-ci-catch-up.mjs'), '--if-behind'], { cwd: work, env, encoding: 'utf8' })
    const worktrees = () => git(work, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '))
    return { root, tmp, work, run, worktrees }
  }

  it('is a no-op when the ledger matches origin/main: prints "nothing to do", creates no worktree', () => {
    const t = setup({ remote: ['20260101000000', '20260102000000', '20260103000000'], local: ['20260101000000', '20260102000000', '20260103000000'] })
    const r = t.run()
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('up to date with main')
    expect(r.stdout).toContain('e2e-ci: nothing to do')
    expect(r.stdout).not.toContain('temporary worktree')
    expect(t.worktrees()).toHaveLength(1)
    expect(fs.readdirSync(t.tmp)).toEqual([])
    expect(fs.existsSync(path.join(t.root, 'docker-cwd'))).toBe(false) // the apply path never ran
  })

  it('behind main with a diverged checkout: applies from a temporary worktree, propagates the child exit code, removes the worktree', () => {
    const t = setup({
      remote: ['20260101000000', '20260102000000'],
      local: ['20260101000000', '20260102000000', '20260103000000', '20260104000000'],
      branchMigration: '20260104000000',
    })
    const r = t.run()
    expect(r.stdout).toContain('e2e-ci is 1 migration(s) behind main')
    expect(r.stdout).toContain('applying from a temporary worktree at origin/main')
    // The child (origin/main's copy, run with the stub docker that exits 1) refused: its exit code is ours.
    expect(r.stderr).toContain('REFUSED')
    expect(r.stderr).toContain('supabase_db_e2e-ci is not running')
    expect(r.status).toBe(1)
    // The child ran inside the temp worktree under TMPDIR ...
    const childCwd = fs.readFileSync(path.join(t.root, 'docker-cwd'), 'utf8').trim()
    expect(path.dirname(childCwd)).toBe(t.tmp)
    expect(path.basename(childCwd)).toMatch(/^e2e-ci-catch-up-/)
    // ... and both the registration and the directory are gone afterwards.
    expect(t.worktrees()).toHaveLength(1)
    expect(fs.readdirSync(t.tmp)).toEqual([])
    expect(r.stderr).not.toContain('could not remove the temporary worktree')
  })
})
