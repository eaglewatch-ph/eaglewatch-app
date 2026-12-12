// replay-ok: Disposable SQL test helper with synthetic rows, not a migration generator.
// scripts/mcdo-form/lib/psql-sessions.mjs — named psql sessions against the dedicated pipeline test database, for the McDo
// lock-order proof (scripts/mcdo-form/lock-order-concurrency.mjs, plan docs/superpowers/plans/2026-11-15-mcdo-lock-order.md §6.1).
//
// Sessions are parallel `docker exec -i <db container> psql` processes (the repo has no `pg` package; same pattern as
// claim-concurrency.mjs). Each carries an application_name (`lo-H`, `lo-P`, `lo-Q`, `lo-R`), so the observer can map
// pg_blocking_pids() back to a session name. Target is the dedicated pipeline DB only (container supabase_db_eaglewatch-pipeline,
// override DB_CONTAINER, must contain "pipeline"; never the shared e2e-ci stack). Nothing here stops or resets the stack.
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const CONTAINER = process.env.DB_CONTAINER ?? 'supabase_db_eaglewatch-pipeline'
export function assertPipelineContainer() {
  if (!/pipeline/.test(CONTAINER) || /e2e-ci/.test(CONTAINER)) {
    throw new Error(`refusing DB_CONTAINER=${CONTAINER}: only a dedicated "pipeline" test database is allowed`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export { sleep }

const psqlArgs = (extra = []) => ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-qtA', ...extra]

/** One synchronous psql run of `sql` on stdin (autocommit per statement, like `psql -f -`). */
export function run(sql, { stopOnError = true } = {}) {
  const r = spawnSync('docker', psqlArgs(['-f', '-'].concat(stopOnError ? ['-v', 'ON_ERROR_STOP=1'] : [])), {
    input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  })
  return { code: r.status, out: `${r.stdout ?? ''}`, err: `${r.stderr ?? ''}` }
}
export function must(sql) {
  const r = run(sql)
  if (r.code !== 0) throw new Error(`psql failed: ${r.err.trim()}`)
  return r.out
}
export const q1 = (sql) => must(sql).trim()

// ---- production call shape ---------------------------------------------------------------------------------------------------
// The apply route (Supabase apply_migration) is believed to run the whole file as ONE simple-protocol Query: one implicit
// transaction. psql's `\gexec` sends each result cell through PQexec as one Query, which is exactly that shape for a file of any
// size (a `psql -c "<text>"` argument would hit the 128 KB exec limit; `psql -f` autocommits per statement and is NOT used).
export function stageFile(file) {
  const dest = `/tmp/lo-${randomUUID()}.sql`
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'sh', '-c', `cat > ${dest}`], { input: readFileSync(file) })
  if (r.status !== 0) throw new Error(`could not stage ${file} in the container`)
  return dest
}
const gexecScript = (dest, prefix) => `\\set mig \`cat ${dest}\`\nselect ${prefix ? `'${prefix}' || ` : ''}:'mig' as q \\gexec\n`
/** The whole file as ONE simple-protocol Query (production call shape). Returns {code,out,err}. */
export function applyLikeApplyMigration(file) {
  return run(gexecScript(stageFile(file), ''), { stopOnError: true })
}
/** A bare `psql -f`: autocommit per statement. Only for proving that a split run is refused (probe, rehearsal R4). */
export function applyBarePsqlF(file) {
  const dest = stageFile(file)
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-qtA', '-v', 'ON_ERROR_STOP=1', '-f', dest], { encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout ?? ''}`, err: `${r.stderr ?? ''}` }
}

// ---- observer ------------------------------------------------------------------------------------------------------------------
/** Names of the lo-* sessions that `name` is blocked by (pg_blocking_pids mapped back to application_name). */
export function blockedBy(name) {
  const out = must(`select distinct b.application_name from pg_stat_activity w
      cross join lateral unnest(pg_blocking_pids(w.pid)) bp(pid) join pg_stat_activity b on b.pid = bp.pid
     where w.application_name = '${name}'`)
  return out.split('\n').map((s) => s.trim()).filter(Boolean)
}
/** What `name` waits for: rows `holder|locktype|relation` from pg_locks (ungranted) joined to pg_blocking_pids. */
export function waitInfo(name) {
  const out = must(`select coalesce(b.application_name, '?') || '|' || l.locktype || '|' || coalesce(l.relation::regclass::text, '')
      from pg_stat_activity w join pg_locks l on l.pid = w.pid and not l.granted
      cross join lateral unnest(pg_blocking_pids(w.pid)) bp(pid) left join pg_stat_activity b on b.pid = bp.pid
     where w.application_name = '${name}'`)
  return out.split('\n').map((s) => s.trim()).filter(Boolean)
}
export const isWaitingOnLock = (name) =>
  q1(`select count(*) from pg_stat_activity where application_name = '${name}' and wait_event_type = 'Lock'`) !== '0'
export function terminateSessions() {
  run(`select pg_terminate_backend(pid) from pg_stat_activity where application_name like 'lo-%' and pid <> pg_backend_pid();`, { stopOnError: false })
}

// ---- sessions ------------------------------------------------------------------------------------------------------------------
export class Session {
  constructor(name, { deadlockTimeout = '200ms', lockTimeout = '20s' } = {}) {
    this.name = name
    this.out = ''
    this.err = ''
    this.n = 0
    this.p = spawn('docker', ['exec', '-i', '-e', `PGAPPNAME=${name}`, CONTAINER, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-qtA'])
    this.p.stdout.on('data', (d) => { this.out += d })
    this.p.stderr.on('data', (d) => { this.err += d })
    this.closed = new Promise((resolve) => this.p.on('close', () => resolve()))
    this.send(`set deadlock_timeout = '${deadlockTimeout}'; set lock_timeout = '${lockTimeout}';`)
  }
  send(sql) { this.p.stdin.write(sql.endsWith('\n') ? sql : `${sql}\n`); return this }
  /** Sends a marker select and returns the token that appears in `out` once everything before it has run. */
  mark() { const t = `MARK-${this.name}-${++this.n}`; this.send(`select '${t}';`); return t }
  async waitFor(token, ms = 20000) {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) { if (this.out.includes(token)) return true; await sleep(50) }
    return false
  }
  /** Waits until everything sent so far has run ('done') or the session waits on a lock ('blocked'); max 5 s ('timeout'). */
  async settle(ms = 5000) {
    const tok = this.mark()
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      if (this.out.includes(tok)) return 'done'
      if (isWaitingOnLock(this.name)) return 'blocked'
      await sleep(100)
    }
    return 'timeout'
  }
  /** Waits (max `ms`) until this session is blocked by `holder`; false when it never is. */
  async blockedBy(holder, ms = 8000) {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      if (blockedBy(this.name).includes(holder)) return true
      await sleep(150)
    }
    return false
  }
  release() { return this.send('commit;') }
  /** Rolls back anything open, forces the stats flush (so pg_stat_database.deadlocks is current) and closes. */
  async end() {
    this.send('rollback;')
    this.send('select pg_stat_force_next_flush();')
    const tok = this.mark()
    await this.waitFor(tok, 40000)
    this.p.stdin.end()
    await Promise.race([this.closed, sleep(5000)])
  }
  /** Stderr lines that are errors (WARNING/NOTICE lines are not). */
  errors() { return this.err.split('\n').filter((l) => /^(ERROR|FATAL|psql: error)/.test(l)) }
  lines(tag) { return this.out.split('\n').filter((l) => l.startsWith(`${tag}|`)).map((l) => l.slice(tag.length + 1)) }
  /** Sends the migration file as ONE Query (production call shape); with hold:true it is prefixed `begin;` and left open. */
  applyMigration(file, { hold = false } = {}) {
    return this.send(gexecScript(stageFile(file), hold ? 'begin;' : ''))
  }
}
