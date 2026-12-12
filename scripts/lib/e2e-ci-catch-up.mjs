// Pure logic for scripts/e2e-ci-catch-up.mjs (no docker, supabase or fs access here,
// so scripts/__tests__/e2e-ci-catch-up.test.ts can cover it).
import path from 'node:path'

export const BACKUP_PREFIX = 'e2e-ci-'
export const BACKUP_SUFFIX = '.sql'
export const KEEP_BACKUPS = 3
// e2e-ci-20261104T093015.sql  (UTC)
const BACKUP_NAME_RE = /^e2e-ci-\d{8}T\d{6}\.sql$/

// Roles the stack's own services connect with. A connection with an empty
// application_name counts as "ours" only when it comes from one of these roles over
// the network (client_addr set): a test script or psql session connects as `postgres`
// (or a test role), so it still counts as busy.
const STACK_SERVICE_ROLES = new Set([
  'supabase_admin',
  'supabase_auth_admin',
  'supabase_storage_admin',
  'supabase_functions_admin',
  'supabase_replication_admin',
  'authenticator',
  'pgbouncer',
])

export function isStackServiceApplication(applicationName) {
  const name = String(applicationName ?? '')
  return (
    name === 'supabase_mt_realtime' ||
    name.startsWith('cluster_node_realtime@') ||
    /^PostgREST \d[\d.]*$/.test(name)
  )
}

// rows: [{ pid, application_name, usename, client_addr }] (client backends only).
// Returns the connections that are NOT the stack's own services (and not `selfPid`).
export function foreignConnections(rows, selfPid) {
  return rows.filter((r) => {
    if (selfPid != null && Number(r.pid) === Number(selfPid)) return false
    const app = String(r.application_name ?? '')
    if (app !== '') return !isStackServiceApplication(app)
    const networked = String(r.client_addr ?? '') !== ''
    return !(networked && STACK_SERVICE_ROLES.has(String(r.usename ?? '')))
  })
}

export function describeConnection(r) {
  const app = String(r.application_name ?? '') || '(no application_name)'
  return `pid ${r.pid} ${r.usename ?? '?'} ${app}${r.client_addr ? ` from ${r.client_addr}` : ''}`
}

// `supabase migration list --local --output-format json` prints status lines, the JSON,
// then maybe an "update available" banner. (`--output-format` is the CLI's global format
// flag; `-o/--output` belongs to `supabase status` and only selects its variable format.)
// Take the text from the first line that starts with `{` to the last `}`, so a future
// CLI that pretty-prints (multi-line, indented) JSON still parses.
export function parseMigrationList(output) {
  const lines = String(output ?? '').split(/\r?\n/)
  const start = lines.findIndex((l) => l.trim().startsWith('{'))
  if (start < 0) throw new Error('migration list: no JSON line found in the supabase output')
  const rest = lines.slice(start).join('\n')
  const end = rest.lastIndexOf('}')
  const text = end < 0 ? rest.trim() : rest.slice(0, end + 1).trim()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw new Error(`migration list: JSON line is malformed (${e.message})`)
  }
  if (!parsed || !Array.isArray(parsed.migrations)) {
    throw new Error('migration list: JSON has no "migrations" array')
  }
  return parsed.migrations.map((m) => ({
    local: m?.local ? String(m.local) : '',
    remote: m?.remote ? String(m.remote) : '',
  }))
}

// Versions are fixed-width timestamps, but compare numerically-by-length to be safe.
function compareVersions(a, b) {
  if (a.length !== b.length) return a.length - b.length
  return a < b ? -1 : a > b ? 1 : 0
}

// pending: in the repo, not yet in the stack. dbOnly: in the stack, not in the repo.
// outOfOrder: pending versions older than the newest applied one (they are why
// `--include-all` is needed).
export function computeMigrationPlan(migrations) {
  const applied = migrations.filter((m) => m.local && m.remote).map((m) => m.local)
  const pending = migrations.filter((m) => m.local && !m.remote).map((m) => m.local).sort(compareVersions)
  const dbOnly = migrations.filter((m) => !m.local && m.remote).map((m) => m.remote).sort(compareVersions)
  const newestApplied = [...applied, ...dbOnly].sort(compareVersions).at(-1) ?? ''
  const outOfOrder = newestApplied ? pending.filter((v) => compareVersions(v, newestApplied) < 0) : []
  return { applied, pending, dbOnly, outOfOrder, newestApplied }
}

const pad = (n) => String(n).padStart(2, '0')

export function backupFileName(date) {
  const d = date
  const stamp =
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  return `${BACKUP_PREFIX}${stamp}${BACKUP_SUFFIX}`
}

// Which files to delete so only the newest `keep` backups remain. Only names that match
// the backup pattern are ever considered; anything else in the dir is left alone.
export function selectBackupsToDelete(files, keep = KEEP_BACKUPS) {
  const mine = files.filter((f) => BACKUP_NAME_RE.test(f)).sort() // the stamp sorts chronologically
  return mine.slice(0, Math.max(0, mine.length - keep))
}

// `ps -axo command` lines that are a running `playwright test` (the runner, or a
// node process started via npx / the playwright bin). Our own `ps` call never matches.
export function findPlaywrightTests(psOutput) {
  return String(psOutput ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /(^|[\s/])playwright(\.js|\/cli\.js)?\s+test(\s|$)/.test(l) || /@playwright\/test\/cli\.js\s+test(\s|$)/.test(l))
}

// A Next.js dev/prod server on ANY port. Its database traffic goes through PostgREST,
// which pg_stat_activity classification deliberately ignores, so only the process list
// can reveal it. Matches `next dev`, `next start` (also via a path such as
// .../bin/next dev) and the `next-server` process title; not `grep next`, `nextcloud`
// or `next build`.
export function findNextServers(psOutput) {
  return String(psOutput ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /(^|[\s/])next\s+(dev|start)(\s|$)/.test(l) || /(^|[\s/])next-server(\s|$)/.test(l))
}

// `ps -axo pid=,command=` lines -> [{ pid, command }] for the Next servers
// findNextServers recognises. Lines without a leading pid are skipped.
export function parseNextProcesses(psOutput) {
  const out = []
  for (const line of findNextServers(psOutput)) {
    const m = /^(\d+)\s+(.*)$/.exec(line)
    if (m) out.push({ pid: Number(m[1]), command: m[2] })
  }
  return out
}

// `lsof -a -p <pid> -d cwd -Fn` prints `p<pid>`, `fcwd`, `n<path>`. Returns the path, or
// null when lsof failed or printed no cwd (the caller then counts the process as busy).
/** @param {{ error?: Error | null, status?: number | null, stdout?: string }} result */
export function parseLsofCwd({ error, status, stdout }) {
  if (error || status !== 0) return null
  const n = String(stdout ?? '')
    .split(/\r?\n/)
    .find((l) => l.startsWith('n') && l.length > 1)
  return n ? n.slice(1) : null
}

const inside = (cwd, root) => {
  const r = root.replace(/\/+$/, '')
  return cwd === r || cwd.startsWith(`${r}/`)
}

// True when a supabase/config.toml text sets project_id = "e2e-ci", i.e. the checkout talks
// to the shared stack. The CLI uses it for itself and for Next servers outside the repo.
export const E2E_CI_PROJECT_ID_RE = /^project_id\s*=\s*"e2e-ci"\s*$/m
export function configUsesE2eCi(text) {
  return E2E_CI_PROJECT_ID_RE.test(String(text ?? ''))
}

// procs: [{ pid, command, cwd: string | null, usesE2eCi?: boolean }]; repoRoots: absolute
// (real) paths of this repo's container and worktrees. A Next server whose cwd is inside a
// root is busy; so is one whose cwd is elsewhere but whose supabase/config.toml points at
// e2e-ci (a second clone or an unregistered worktree; the CLI fills usesE2eCi by reading
// it); one whose cwd could not be resolved is busy (fail closed). Any other server (another
// app on this machine) is ignored. Busy entries carry a `reason`.
export function classifyNextServers(procs, repoRoots) {
  const busy = []
  const ignored = []
  for (const p of procs) {
    if (p.cwd == null || p.cwd === '') busy.push({ ...p, reason: 'its working directory could not be resolved' })
    else if (repoRoots.some((r) => inside(p.cwd, r))) busy.push({ ...p, reason: 'inside this repo' })
    else if (p.usesE2eCi === true) busy.push({ ...p, reason: 'outside this repo, but its supabase/config.toml points at e2e-ci' })
    else ignored.push(p)
  }
  return { busy, ignored }
}

// Reads the result of `lsof -nP -iTCP:<port> -sTCP:LISTEN`. lsof exits 1 when nothing
// matches, so status alone is not the signal: a clean "idle" is exit 0/1 with no stdout
// and no stderr. A spawn error, another exit code, or ANY stderr output means the check
// could not be trusted ("unknown"), which the caller treats as a refusal.
// macOS lsof routinely warns that it cannot stat() a Time Machine snapshot volume (three
// lines per volume); that does not affect the TCP socket list, so exactly those lines
// are ignored. Any other stderr line still makes the result unknown.
const BENIGN_LSOF_STDERR = [
  /^lsof: WARNING: can't stat\(\) \S+ file system /,
  /^\s*Output information may be incomplete\.$/,
  /^\s*assuming "dev=[0-9a-f]+" from mount table$/,
]
/** @param {{ error?: Error | null, status?: number | null, stdout?: string, stderr?: string }} result */
export function classifyLsof({ error, status, stdout, stderr }) {
  if (error) return { state: 'unknown', detail: `lsof could not run: ${error.message ?? error}` }
  const out = String(stdout ?? '').trim()
  const err = String(stderr ?? '')
    .split(/\r?\n/)
    .filter((l) => l.trim() && !BENIGN_LSOF_STDERR.some((re) => re.test(l)))
    .join('\n')
    .trim()
  if (err) return { state: 'unknown', detail: `lsof wrote to stderr: ${err.split('\n')[0]}` }
  if (status !== 0 && status !== 1) return { state: 'unknown', detail: `lsof exited ${status}` }
  if (out) return { state: 'busy', detail: out.split('\n').slice(1).join('\n') || out }
  return { state: 'idle', detail: '' }
}

// ---- --check mode (read-only freshness answer, works from any checkout) -------------

// `git ls-tree --name-only origin/main supabase/migrations/` -> sorted migration versions.
// Same file rule as the Supabase CLI: <digits>_<name>.sql; anything else is ignored.
export function parseMainMigrationVersions(lsTreeOutput) {
  const versions = []
  for (const l of String(lsTreeOutput ?? '').split(/\r?\n/)) {
    const m = /^(?:.*\/)?(\d+)_[^/]*\.sql$/.exec(l.trim())
    if (m) versions.push(m[1])
  }
  return [...new Set(versions)].sort(compareVersions)
}

// applied: versions in the stack's ledger. mainVersions: on origin/main. localVersions: in
// THIS checkout's supabase/migrations.
// behindMain: on main, not applied (what catch-up would apply).
// branchOnly: in this checkout, neither on main nor applied (an unmerged branch migration
// the stack lacks; catch-up refuses to touch these).
export function compareStackToMain({ applied, mainVersions, localVersions }) {
  const appliedSet = new Set(applied)
  const mainSet = new Set(mainVersions)
  const behindMain = [...new Set(mainVersions)].filter((v) => !appliedSet.has(v)).sort(compareVersions)
  const branchOnly = [...new Set(localVersions)].filter((v) => !mainSet.has(v) && !appliedSet.has(v)).sort(compareVersions)
  return { behindMain, branchOnly }
}

// -> { line, exitCode }: 0 up to date, 10 behind main or this branch has migrations the stack lacks.
export function formatCheckResult({ behindMain, branchOnly }, mainCount, { offline = false } = {}) {
  const note = offline ? ' (offline: using the cached origin/main)' : ''
  const branchPart = branchOnly.length ? `this branch has ${branchOnly.length} migration(s) the stack lacks` : ''
  if (!behindMain.length && !branchOnly.length) {
    return { line: `e2e-ci: up to date with main (${mainCount} migrations)${note}`, exitCode: 0 }
  }
  const parts = []
  if (behindMain.length) parts.push(`e2e-ci is ${behindMain.length} migration(s) behind main — run: ${CATCH_UP_COMMAND}`)
  if (branchPart) parts.push(behindMain.length ? branchPart : `e2e-ci: ${branchPart}`)
  return { line: `${parts.join('; ')}${note}`, exitCode: 10 }
}

// ---- command line + --if-behind (branch-agnostic "catch up only if behind") --------------

export const CATCH_UP_COMMAND = 'npm run db:e2e-ci:catch-up -- --if-behind'

// argv (without node + script) -> { opts, error, help }. Pure: the default backup dir comes from `homedir`.
// --if-behind may be combined with --dry-run and --allow-busy, never with --check (--check is the read-only
// answer; --if-behind decides from that answer and then applies).
export function parseCatchUpArgs(argv, homedir) {
  const opts = {
    check: false,
    ifBehind: false,
    dryRun: false,
    allowBusy: false,
    backupDir: path.join(homedir, '.cache', 'eaglewatch', 'e2e-ci-backups'),
  }
  const fail = (error) => ({ opts, error, help: false })
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--check') opts.check = true
    else if (a === '--if-behind') opts.ifBehind = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--allow-busy') opts.allowBusy = true
    else if (a === '--backup-dir') {
      const v = argv[++i]
      if (!v) return fail('--backup-dir needs a directory')
      opts.backupDir = path.resolve(v)
    } else if (a.startsWith('--backup-dir=')) opts.backupDir = path.resolve(a.slice('--backup-dir='.length))
    else if (a === '--help' || a === '-h') return { opts, error: null, help: true }
    else return fail(`unknown argument: ${a}`)
  }
  if (opts.check && opts.ifBehind) return fail('--if-behind cannot be combined with --check (--check only reports; --if-behind reports, then applies if behind)')
  return { opts, error: null, help: false }
}

// The apply path refuses unless this checkout's supabase/migrations equals origin/main. With --if-behind such a
// checkout (a branch with its own migrations, a stale checkout, untracked migration files) runs the apply from a
// temporary detached worktree at origin/main instead, so unmerged migrations still never reach the shared stack.
export function needsTempWorktree({ migrationsDiffer, untrackedMigrations }) {
  return Boolean(migrationsDiffer) || (untrackedMigrations ?? []).length > 0
}

// argv for `node <tmp>/scripts/e2e-ci-catch-up.mjs ...`: the same flags minus --if-behind. The backup dir is
// always passed resolved, because the child runs with another cwd.
export function tempWorktreeChildArgs(opts) {
  const args = []
  if (opts.dryRun) args.push('--dry-run')
  if (opts.allowBusy) args.push('--allow-busy')
  args.push('--backup-dir', opts.backupDir)
  return args
}
