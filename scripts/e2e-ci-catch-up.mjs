#!/usr/bin/env node
// Brings the SHARED local Supabase stack (project_id "e2e-ci", db container
// supabase_db_e2e-ci, API 127.0.0.1:55321) up to main's migrations WITHOUT a reset.
// Other sessions keep test data in that stack, so this never starts, stops, resets or
// removes it; it takes a pg_dumpall backup first and applies only what is pending.
//
//   npm run db:e2e-ci:catch-up -- --dry-run     # every check + the plan, changes nothing
//   npm run db:e2e-ci:catch-up                  # backup, apply, verify
//   npm run db:e2e-ci:catch-up -- --check       # read-only for the stack (refreshes origin/main via git fetch): is it behind main? (one line, exit 0/10/2)
//   npm run db:e2e-ci:catch-up -- --if-behind   # from ANY checkout: --check first; behind main -> the normal apply (every check), else nothing to do
//   flags: --allow-busy  --backup-dir <dir>
//
// Pure logic (parsing, plan, busy classification, backup naming) is in
// scripts/lib/e2e-ci-catch-up.mjs and unit-tested. This file imports only node built-ins and that lib:
// --if-behind relies on it to run origin/main's copy of this script from a temporary worktree without node_modules.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  backupFileName,
  computeMigrationPlan,
  needsTempWorktree,
  parseCatchUpArgs,
  tempWorktreeChildArgs,
  classifyLsof,
  classifyNextServers,
  configUsesE2eCi,
  describeConnection,
  findPlaywrightTests,
  foreignConnections,
  parseLsofCwd,
  parseMigrationList,
  parseNextProcesses,
  parseMainMigrationVersions,
  compareStackToMain,
  formatCheckResult,
  selectBackupsToDelete,
} from './lib/e2e-ci-catch-up.mjs'

const DB_CONTAINER = 'supabase_db_e2e-ci'
const DEV_PORT = 4000
const MAX_OUTPUT = 64 * 1024 * 1024

function usage() {
  console.log(`Usage: node scripts/e2e-ci-catch-up.mjs [--check | --if-behind] [--dry-run] [--allow-busy] [--backup-dir <dir>]

Applies main's pending migrations to the shared e2e-ci stack without a reset.
  --check            read-only for the stack (refreshes origin/main with git fetch); one-line answer "is e2e-ci behind main?" from any checkout; exit 0 up to date,
                     10 behind (or this branch has migrations the stack lacks), 2 cannot tell. No busy checks, no backup.
  --if-behind        from any checkout: run the --check logic; up to date -> "nothing to do" (exit 0); cannot tell -> exit 2; behind main -> the normal
                     apply with every safety check. When this checkout's migrations differ from origin/main the apply runs from a temporary detached
                     worktree at origin/main (removed afterwards). Combine with --dry-run / --allow-busy; not with --check.
  --dry-run          run every check and print the plan; apply nothing, take no backup
  --allow-busy       go ahead although a dev server, playwright run or foreign DB client is active
  --backup-dir <dir> where pg_dumpall backups go (default ~/.cache/eaglewatch/e2e-ci-backups)`)
}

function parseArgs(argv) {
  const { opts, error, help } = parseCatchUpArgs(argv, os.homedir())
  if (help) {
    usage()
    process.exit(0)
  }
  if (error) {
    console.error(`e2e-ci catch-up: ${error}`)
    usage()
    process.exit(error.startsWith('--if-behind cannot') ? 2 : 1)
  }
  return opts
}

function die(msg) {
  console.error(`e2e-ci catch-up: ${msg}`)
  process.exit(1)
}

// Argument-array spawn, never a shell string. Returns { ok, status, stdout, stderr }.
function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: MAX_OUTPUT, ...options })
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    error: r.error,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  }
}

const psql = (sql) => run('docker', ['exec', DB_CONTAINER, 'psql', '-U', 'postgres', '-At', '-F', '\x1f', '-c', sql])

function listMigrations(cwd) {
  const r = run('supabase', ['migration', 'list', '--local', '--output-format', 'json'], { cwd })
  if (!r.ok) throw new Error(`supabase migration list --local failed: ${(r.stderr || r.stdout || String(r.error)).trim().split('\n').slice(-3).join(' | ')}`)
  return parseMigrationList(`${r.stdout}\n${r.stderr}`)
}

// Read-only for the stack. Never starts, stops, resets or writes to it; the only write is
// `git fetch origin main`, which refreshes the shared origin/main ref. Does not require this checkout to match main.
// Returns { cannot: reason } or { root, result, line, exitCode } (exit 0 up to date, 10 behind or branch-only).
function evaluateCheck() {
  const cannot = (why) => ({ cannot: why })
  const top = run('git', ['rev-parse', '--show-toplevel'])
  if (!top.ok) return cannot('not inside a git checkout')
  const root = fs.realpathSync(top.stdout.trim())
  // listMigrations reads whatever project_id this checkout names, so from a private <wt>.stack copy it would
  // report that stack as e2e-ci. Same guard as the apply path.
  const configPath = path.join(root, 'supabase', 'config.toml')
  if (!fs.existsSync(configPath) || !configUsesE2eCi(fs.readFileSync(configPath, 'utf8'))) return cannot('config.toml does not point at e2e-ci')
  const fetched = run('git', ['fetch', 'origin', 'main'], { cwd: root, timeout: 15000 })
  const offline = !fetched.ok
  const tree = run('git', ['ls-tree', '--name-only', 'origin/main', 'supabase/migrations/'], { cwd: root })
  if (!tree.ok) return cannot(`no origin/main ref to compare with${offline ? ' and git fetch failed' : ''}`)
  const mainVersions = parseMainMigrationVersions(tree.stdout)
  if (!mainVersions.length) return cannot('origin/main lists no migrations')
  let migrations
  try {
    migrations = listMigrations(root)
  } catch (e) {
    return cannot(e.message)
  }
  const result = compareStackToMain({
    applied: migrations.filter((m) => m.remote).map((m) => m.remote),
    mainVersions,
    localVersions: migrations.filter((m) => m.local).map((m) => m.local),
  })
  return { root, result, ...formatCheckResult(result, mainVersions.length, { offline }) }
}

// --check: prints ONE line; exit 0 up to date, 10 behind, 2 cannot tell.
function runCheck() {
  const r = evaluateCheck()
  if (r.cannot) {
    console.log(`e2e-ci: cannot tell if it is behind main (${r.cannot})`)
    process.exit(2)
  }
  console.log(r.line)
  process.exit(r.exitCode)
}

// --if-behind, step 1: the --check answer decides. Up to date / cannot tell end the run here; behind main either
// returns (apply from this checkout, which already matches origin/main) or hands the whole run to a temporary
// worktree at origin/main and exits with its code. Returns the checkout root to apply from.
function ifBehindGate(opts) {
  const r = evaluateCheck()
  if (r.cannot) {
    console.log(`e2e-ci: cannot tell if it is behind main (${r.cannot})`)
    process.exit(2)
  }
  console.log(r.line)
  if (!r.result.behindMain.length) {
    // Up to date; a branch-only migration (exit 10 from --check) is never applied by catch-up, so nothing to do either.
    console.log('e2e-ci: nothing to do')
    process.exit(0)
  }
  const { root } = r
  const diff = run('git', ['diff', '--quiet', 'origin/main', '--', 'supabase/migrations'], { cwd: root })
  const untracked = run('git', ['ls-files', '--others', '--', 'supabase/migrations'], { cwd: root })
  const differs = needsTempWorktree({
    migrationsDiffer: diff.status === 1,
    untrackedMigrations: untracked.ok ? untracked.stdout.split('\n').filter(Boolean) : [],
  })
  if (!differs) return root
  console.log("this checkout's supabase/migrations differ from origin/main: applying from a temporary worktree at origin/main instead.")
  process.exit(runFromTempWorktree(root, opts))
}

// Runs origin/main's copy of this script (no --if-behind) in a detached worktree under the OS temp dir and always
// removes the worktree afterwards (never --force). Returns the exit code to use.
function runFromTempWorktree(root, opts) {
  for (const file of ['scripts/e2e-ci-catch-up.mjs', 'scripts/lib/e2e-ci-catch-up.mjs']) {
    if (!run('git', ['cat-file', '-e', `origin/main:${file}`], { cwd: root }).ok) {
      console.error(`e2e-ci catch-up: origin/main has no ${file} yet, so it cannot be run from a temporary worktree. Run catch-up from a checkout whose migrations match origin/main.`)
      return 2
    }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ci-catch-up-'))
  const added = run('git', ['worktree', 'add', '--detach', tmp, 'origin/main'], { cwd: root })
  if (!added.ok) {
    fs.rmSync(tmp, { recursive: true, force: true }) // our own, empty directory
    console.error(`e2e-ci catch-up: git worktree add failed: ${added.stderr.trim() || added.error}`)
    return 1
  }
  // A Ctrl-C reaches the child too; ignoring it here lets spawnSync return so the cleanup below still runs.
  const ignore = () => {}
  process.on('SIGINT', ignore)
  process.on('SIGTERM', ignore)
  let code = 1
  try {
    const child = spawnSync(process.execPath, [path.join(tmp, 'scripts', 'e2e-ci-catch-up.mjs'), ...tempWorktreeChildArgs(opts)], { cwd: tmp, stdio: 'inherit' })
    code = child.status ?? 1
  } finally {
    const removed = run('git', ['worktree', 'remove', tmp], { cwd: root })
    if (!removed.ok) {
      console.error(`e2e-ci catch-up: could not remove the temporary worktree ${tmp} (${removed.stderr.trim() || removed.error}). Remove it yourself: git worktree remove ${tmp}`)
    }
    process.off('SIGINT', ignore)
    process.off('SIGTERM', ignore)
  }
  return code
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.check) return runCheck()
  // --if-behind: the gate may end the run; otherwise this checkout matches origin/main and the normal path below applies.
  // npm can start us in a subdirectory of the checkout; the rule below wants the root, so move there.
  if (opts.ifBehind) process.chdir(ifBehindGate(opts))
  const problems = [] // refusals; the run stops after the checks if any are left
  const refuse = (msg) => problems.push(msg)
  const note = (msg) => console.log(msg)

  // 1. Repo checks ----------------------------------------------------------------
  const top = run('git', ['rev-parse', '--show-toplevel'])
  if (!top.ok) die('not inside a git checkout')
  const root = fs.realpathSync(top.stdout.trim())
  // Repo roots for the Next-server check: the container (parent of the shared git dir,
  // which holds .worktrees/*) plus every registered worktree.
  const repoRoots = new Set([root])
  const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root })
  if (common.ok) repoRoots.add(fs.realpathSync(path.dirname(common.stdout.trim())))
  const wts = run('git', ['worktree', 'list', '--porcelain'], { cwd: root })
  if (wts.ok) {
    for (const l of wts.stdout.split('\n')) {
      if (!l.startsWith('worktree ')) continue
      try {
        repoRoots.add(fs.realpathSync(l.slice('worktree '.length).trim()))
      } catch {
        // a pruned worktree directory: nothing can be running from it
      }
    }
  }
  if (fs.realpathSync(process.cwd()) !== root) die(`run this from the repo root (${root}), not ${process.cwd()}`)
  const configPath = path.join(root, 'supabase', 'config.toml')
  if (!fs.existsSync(configPath) || !configUsesE2eCi(fs.readFileSync(configPath, 'utf8'))) {
    die('supabase/config.toml does not have project_id = "e2e-ci"; this script only serves the shared e2e-ci stack')
  }
  const fetched = run('git', ['fetch', 'origin', 'main'], { cwd: root })
  if (!fetched.ok) die(`git fetch origin main failed: ${fetched.stderr.trim()}`)
  const diff = run('git', ['diff', '--quiet', 'origin/main', '--', 'supabase/migrations'], { cwd: root })
  if (diff.status === 1) {
    refuse('supabase/migrations differs from origin/main (a branch migration, or this checkout is behind main). Run from a checkout whose migrations match origin/main so unmerged migrations never reach the shared stack.')
  } else if (!diff.ok) {
    refuse(`git diff against origin/main failed: ${diff.stderr.trim() || diff.error}`)
  }
  const untracked = run('git', ['ls-files', '--others', '--', 'supabase/migrations'], { cwd: root })
  if (!untracked.ok) refuse(`git ls-files failed: ${untracked.stderr.trim()}`)
  else if (untracked.stdout.trim()) refuse(`untracked files in supabase/migrations:\n    ${untracked.stdout.trim().split('\n').join('\n    ')}`)

  // 2. Stack is running (never started or stopped here) ---------------------------
  const inspect = run('docker', ['inspect', '-f', '{{.State.Running}}', DB_CONTAINER])
  const stackUp = inspect.ok && inspect.stdout.trim() === 'true'
  if (!stackUp) refuse(`${DB_CONTAINER} is not running. Start the shared stack yourself (npm run db:start); this script never starts or stops it.`)

  // 3. In-use checks --------------------------------------------------------------
  const busy = []
  // A check that cannot run counts as busy (refused unless --allow-busy), never as idle.
  const lsof = classifyLsof(run('lsof', ['-nP', `-iTCP:${DEV_PORT}`, '-sTCP:LISTEN']))
  if (lsof.state === 'busy') busy.push(`something is listening on tcp:${DEV_PORT}:\n      ${lsof.detail.split('\n').join('\n      ')}`)
  else if (lsof.state === 'unknown') busy.push(`could not check tcp:${DEV_PORT}: ${lsof.detail}`)
  const ps = run('ps', ['-axo', 'pid=,command='])
  if (!ps.ok) busy.push(`could not check running processes: ps ${ps.error ? ps.error.message : `exited ${ps.status}`}`)
  else {
    const pw = findPlaywrightTests(ps.stdout)
    if (pw.length) busy.push(`a playwright test run is active:\n      ${pw.join('\n      ')}`)
    // A Next server running from THIS repo (the container or any of its worktrees) counts,
    // and so does one elsewhere (a second clone, an unregistered worktree) whose
    // supabase/config.toml points at e2e-ci; other apps on the machine (DRMed,
    // command-centre) are noted and ignored. A server whose cwd cannot be resolved counts
    // as busy; a missing or unreadable config keeps the location rule.
    const procs = parseNextProcesses(ps.stdout).map((p) => {
      const cwd = parseLsofCwd(run('lsof', ['-a', '-p', String(p.pid), '-d', 'cwd', '-Fn']))
      let usesE2eCi = false
      if (cwd) {
        try {
          usesE2eCi = configUsesE2eCi(fs.readFileSync(path.join(cwd, 'supabase', 'config.toml'), 'utf8'))
        } catch {
          // no readable config: fall back to the location rule
        }
      }
      return { ...p, cwd, usesE2eCi }
    })
    const nx = classifyNextServers(procs, [...repoRoots])
    for (const p of nx.ignored) note(`note: ignoring next server pid ${p.pid} (cwd ${p.cwd}) - not this repo`)
    if (nx.busy.length) {
      busy.push(
        `a Next.js server is running (its DB traffic goes through PostgREST, so pg_stat_activity cannot show it):\n      ${nx.busy
          .map((p) => `pid ${p.pid} (cwd ${p.cwd ?? 'unknown'}; ${p.reason}) ${p.command}`)
          .join('\n      ')}`,
      )
    }
  }
  if (stackUp) {
    const act = psql(
      "select pid, application_name, usename, coalesce(client_addr::text, '') from pg_stat_activity " +
        "where backend_type = 'client backend' and pid <> pg_backend_pid()",
    )
    if (!act.ok) refuse(`could not read pg_stat_activity: ${act.stderr.trim()}`)
    else {
      const rows = act.stdout
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const [pid, application_name, usename, client_addr] = l.split('\x1f')
          return { pid, application_name, usename, client_addr }
        })
      const foreign = foreignConnections(rows, null)
      if (foreign.length) busy.push(`${foreign.length} database client connection(s) that are not the stack's own services:\n      ${foreign.map(describeConnection).join('\n      ')}`)
    }
  }
  if (busy.length) {
    const text = `the shared stack looks in use:\n    - ${busy.join('\n    - ')}`
    if (opts.allowBusy) note(`WARNING (--allow-busy): ${text}`)
    else refuse(`${text}\n    Wait for it to finish, or pass --allow-busy if you know it is safe.`)
  }

  // 4. Pending list ---------------------------------------------------------------
  let plan = null
  if (stackUp) {
    try {
      plan = computeMigrationPlan(listMigrations(root))
    } catch (e) {
      refuse(e.message)
    }
  }
  if (plan) {
    if (plan.dbOnly.length) refuse(`the stack has ${plan.dbOnly.length} migration(s) main lacks: ${plan.dbOnly.join(', ')}. Not safe to catch up; ask the owner.`)
    note(`stack: ${plan.applied.length} applied, ${plan.pending.length} pending, ${plan.dbOnly.length} db-only (newest applied ${plan.newestApplied || 'none'})`)
    if (plan.pending.length) note(`pending:\n  ${plan.pending.join('\n  ')}`)
    if (plan.outOfOrder.length) note(`older than the newest applied (why --include-all is needed):\n  ${plan.outOfOrder.join('\n  ')}`)
  }

  if (problems.length) {
    console.error(`\nREFUSED${opts.dryRun ? ' (dry run)' : ''}:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    process.exit(1)
  }
  if (!plan.pending.length) {
    note('e2e-ci is already up to date with main; nothing to apply, no backup taken.')
    process.exit(0)
  }

  const backupPath = path.join(opts.backupDir, backupFileName(new Date()))
  if (opts.dryRun) {
    note(`\nDRY RUN, nothing applied. Plan:\n  1. pg_dumpall ${DB_CONTAINER} -> ${backupPath} (keep newest 3 in ${opts.backupDir})\n  2. supabase migration up --local --include-all  (${plan.pending.length} migration(s))\n  3. supabase migration list --local  (expect 0 pending, 0 db-only)\n  4. notify pgrst, 'reload schema'`)
    process.exit(0)
  }

  // 5. Backup ---------------------------------------------------------------------
  fs.mkdirSync(opts.backupDir, { recursive: true })
  note(`\nbacking up to ${backupPath} ...`)
  const fd = fs.openSync(backupPath, 'w', 0o600)
  let dump
  try {
    dump = spawnSync('docker', ['exec', DB_CONTAINER, 'pg_dumpall', '-U', 'postgres'], { stdio: ['ignore', fd, 'pipe'], encoding: 'utf8' })
  } finally {
    fs.closeSync(fd)
  }
  const size = fs.existsSync(backupPath) ? fs.statSync(backupPath).size : 0
  let tail = ''
  if (size) {
    const rfd = fs.openSync(backupPath, 'r')
    try {
      const len = Math.min(200, size)
      const buf = Buffer.alloc(len)
      fs.readSync(rfd, buf, 0, len, fs.fstatSync(rfd).size - len)
      tail = buf.toString('utf8')
    } finally {
      fs.closeSync(rfd)
    }
  }
  if (dump.status !== 0 || size === 0 || !tail.includes('database cluster dump complete')) {
    fs.rmSync(backupPath, { force: true }) // our own, unusable file
    die(`backup failed (exit ${dump.status}, ${size} bytes): ${(dump.stderr ?? '').trim().split('\n').slice(-3).join(' | ')}. Nothing was applied.`)
  }
  for (const f of selectBackupsToDelete(fs.readdirSync(opts.backupDir))) fs.rmSync(path.join(opts.backupDir, f), { force: true })
  note(`backup ok (${(size / 1024 / 1024).toFixed(1)} MB)`)

  // 6. Apply ----------------------------------------------------------------------
  note('applying pending migrations ...')
  const up = spawnSync('supabase', ['migration', 'up', '--local', '--include-all'], { cwd: root, stdio: 'inherit' })
  if (up.status !== 0) {
    console.error(`\nmigration up FAILED (exit ${up.status}). A backup from just before it is at ${backupPath}.\nRestoring it is the owner's call; this script does not attempt a restore.`)
    process.exit(1)
  }

  // 7. Verify ---------------------------------------------------------------------
  const after = computeMigrationPlan(listMigrations(root))
  if (after.pending.length || after.dbOnly.length) {
    console.error(`verify FAILED: ${after.pending.length} pending, ${after.dbOnly.length} db-only after applying. Backup: ${backupPath}`)
    process.exit(1)
  }
  const reload = psql("notify pgrst, 'reload schema'")
  if (!reload.ok) console.error(`warning: notify pgrst failed: ${reload.stderr.trim()}`)
  const total = after.applied.length
  note(`done: applied ${plan.pending.length}, now ${total}/${total} in sync with main, PostgREST schema reloaded. Backup: ${backupPath}`)
}

main()
