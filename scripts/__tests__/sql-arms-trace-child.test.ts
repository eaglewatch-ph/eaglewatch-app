import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { assembleArms, executionHash, payloadFrom } from '../lib/sql-arms-attempts.mjs'
import { checkSqlArmsDeps } from '../lib/sql-arms-completeness.mjs'
import { SOLO_PATTERN, classifySolo, forbiddenSources } from '../lib/sql-arms-trace-child.mjs'

// The fresh-process tracer behind the SQL-arms local cache (scripts/lib/sql-arms-trace-child.mjs, spec §1). Each fixture is a
// minimal repo root under fixtures/sql-arms-cache/<case>/ with one spec (a.mjs) and, where the case needs it, a helper.

const REPO_ROOT = resolve(__dirname, '..', '..')
const CHILD = join(REPO_ROOT, 'scripts/lib/sql-arms-trace-child.mjs')
const FIXTURES = join(__dirname, 'fixtures', 'sql-arms-cache')
const run = promisify(execFile)

type Traced = { ok: true; observed: string[]; exportHash: string; image: string; solo: boolean } | { ok: false; why: string }

/** Run the child like the cache lib does; returns the ONE stdout line parsed. A non-zero exit rejects. */
async function trace(root: string, name = 'a.mjs'): Promise<Traced> {
  const { stdout } = await run(process.execPath, [CHILD, name, root], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 60_000 })
  expect(stdout.trim().split('\n')).toHaveLength(1)
  return JSON.parse(stdout) as Traced
}
const fixture = (c: string) => join(FIXTURES, c)

describe('trace child: one fresh process per spec', () => {
  it('plain: ok, observed lists the spec and its payload file, exportHash equals the executionHash computed here', async () => {
    const root = fixture('plain')
    const t = await trace(root)
    expect(t.ok).toBe(true)
    if (!t.ok) return
    expect(t.observed).toEqual(['scripts/sql-arms/a.mjs', 'supabase/migrations/m.sql'])
    expect(t.exportHash).toMatch(/^[0-9a-f]{64}$/)
    expect(t.image).toBe('postgres:17-alpine')
    const spec = (await import(join(root, 'scripts/sql-arms/a.mjs'))).default
    const assembled = assembleArms(spec, payloadFrom({ ...spec.payloadFrom, file: join(root, spec.payloadFrom.file) }))
    expect(t.exportHash).toBe(executionHash(assembled))
  })

  it('createhash: a helper that imports createHash is cacheable', async () => {
    const t = await trace(fixture('createhash'))
    expect(t.ok).toBe(true)
    if (t.ok) expect(t.observed).toContain('scripts/sql-arms/helpers/tag.mjs')
  })

  it('data-read: a file only READ as text (never imported) may mention Date.now(); it is in observed, not scanned', async () => {
    const t = await trace(fixture('data-read'))
    expect(t.ok).toBe(true)
    if (t.ok) expect(t.observed).toEqual(['lib/clocky.ts', 'scripts/sql-arms/a.mjs', 'supabase/migrations/m.sql'])
  })

  // Each nondeterministic source: not cacheable, and the reason names the file and the source.
  it.each([
    ['date', 'Date'],
    ['performance', 'performance'],
    ['random', 'Math.random'],
    ['crypto', 'node:crypto'],
    ['crypto-namespace', 'node:crypto'],
  ])('%s: not cacheable, why names %s', async (c, source) => {
    const t = await trace(fixture(c))
    expect(t.ok).toBe(false)
    if (!t.ok) {
      expect(t.why).toMatch(/^nondeterministic source: scripts\/sql-arms\/a\.mjs: /)
      expect(t.why).toContain(source)
    }
  })

  // Host-parity (T6) in the checker pass, which runs before the nondeterminism scan, now catches os / process.pid first: still not cacheable.
  const HOST_TAIL = " in a spec or helper — a host-dependent input; GitHub's SQL arms run stands in for the Mac's, so a spec must behave identically on both (header of scripts/lib/sql-arms-completeness.mjs)"
  it('os: not cacheable, why names os.EOL at its file and line as a host-dependent input', async () => {
    const t = await trace(fixture('os'))
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.why).toBe(`trace: scripts/sql-arms/a.mjs:3: os.EOL${HOST_TAIL}`)
  })

  it('pid: a HELPER that reads process.pid is caught and named', async () => {
    const t = await trace(fixture('pid'))
    expect(t).toMatchObject({ ok: false })
    if (!t.ok) expect(t.why).toBe(`trace: scripts/sql-arms/helpers/tag.mjs:1: process.pid${HOST_TAIL}`)
  })

  // The CLI guard (Codex amendments): process.argv in the guard's own condition and body is the module's command line.
  it('guard-complete: the COMPLETE real dry-run-wrap guard (condition + body reading process.argv) is cacheable', async () => {
    const t = await trace(fixture('guard-complete'))
    expect(t).toMatchObject({ ok: true })
  })
  it('guard-fake-binding: the same condition under a non-real pathToFileURL binding is NOT exempt', async () => {
    const t = await trace(fixture('guard-fake-binding'))
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.why).toContain('process.argv')
  })
  it('guard-other-if: process.* under a different `if (process.argv…)` condition is NOT exempt', async () => {
    const t = await trace(fixture('guard-other-if'))
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.why).toContain('process.argv')
  })
  it('process-outside: process.argv outside the guard, in a file that also has the real guard, is NOT exempt', async () => {
    const t = await trace(fixture('process-outside'))
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.why).toBe('nondeterministic source: scripts/sql-arms/helpers/tag.mjs: process.argv')
  })

  it('checker-problem: a spec calling readdirSync fails the checker, why starts "trace:"', async () => {
    const t = await trace(fixture('checker-problem'))
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.why).toMatch(/^trace: .*readdirSync/)
  })

  it('a missing payloadFrom anchor: the child crashes (non-zero exit), never answers ok', async () => {
    await expect(trace(fixture('missing-anchor'))).rejects.toMatchObject({ code: expect.any(Number) })
  })

  it('an unknown spec name is a checker problem, exit 0', async () => {
    const t = await trace(fixture('plain'), 'nope.mjs')
    expect(t.ok).toBe(false)
    if (!t.ok) expect(t.why).toMatch(/^trace: .*no such spec/)
  })
})

describe('checkSqlArmsDeps modules (the code that runs, as opposed to observed)', () => {
  it('lists the spec and the helpers it imports, and excludes files that are only read as data', async () => {
    const opts = { runnerEntry: null, knownRunnerFs: [], isCovered: () => true, only: ['a.mjs'] }
    const imported = await checkSqlArmsDeps({ ...opts, root: fixture('createhash') })
    expect(imported.modules).toEqual(['scripts/sql-arms/a.mjs', 'scripts/sql-arms/helpers/tag.mjs'])
    const data = await checkSqlArmsDeps({ ...opts, root: fixture('data-read') })
    expect(data.observed).toContain('lib/clocky.ts')
    expect(data.modules).toEqual(['scripts/sql-arms/a.mjs'])
  })
})

describe('forbiddenSources (static, never executes)', () => {
  const scan = (text: string, file = 'x.mjs') => forbiddenSources(text, file)

  it('flags Date, performance and Math.random', () => {
    expect(scan('const a = new Date(); const b = performance.now(); const c = Math.random()')).toEqual(['Date', 'Math.random', 'performance'])
    expect(scan("const r = Math['random']()")).toEqual(['Math.random'])
    expect(scan('globalThis.Date.now(); self.performance.now()')).toEqual(['Date', 'performance'])
  })
  it('does not flag a property or key that merely has the name', () => {
    expect(scan('const o = { Date: 1, performance: 2 }; o.Date; o.performance; const { x } = o')).toEqual([])
    expect(scan("const s = 'Date.now() process.pid Math.random()'; const t = `os ${1}`")).toEqual([])
  })
  it('crypto: only createHash is allowed', () => {
    expect(scan("import { createHash } from 'node:crypto'")).toEqual([])
    expect(scan("import { createHash } from 'crypto'")).toEqual([])
    expect(scan("import { createHash as h } from 'node:crypto'")).toEqual([])
    expect(scan("import { randomBytes } from 'node:crypto'")).toEqual(['node:crypto'])
    expect(scan("import { createHash, randomUUID } from 'crypto'")).toEqual(['crypto'])
    expect(scan("import crypto from 'node:crypto'")).toEqual(['node:crypto'])
    expect(scan("import * as c from 'crypto'")).toEqual(['crypto'])
    expect(scan("export { randomBytes } from 'node:crypto'")).toEqual(['node:crypto'])
    expect(scan("export * from 'node:crypto'")).toEqual(['node:crypto'])
    expect(scan("const m = await import('node:crypto')")).toEqual(['node:crypto'])
    expect(scan("import { webcrypto } from 'node:crypto'")).toEqual(['node:crypto'])
    expect(scan('const id = crypto.randomUUID()')).toEqual(['crypto'])
  })
  it('flags any os import', () => {
    expect(scan("import os from 'os'")).toEqual(['os'])
    expect(scan("import { EOL } from 'node:os'")).toEqual(['node:os'])
    expect(scan("export * from 'os'")).toEqual(['os'])
    expect(scan("await import('node:os')")).toEqual(['node:os'])
  })
  it('flags process.* and bare process outside the guard', () => {
    expect(scan('const p = process.pid')).toEqual(['process.pid'])
    expect(scan('const t = process.hrtime()')).toEqual(['process.hrtime'])
    expect(scan("const e = process['env']")).toEqual(['process'])
    expect(scan('const p = process; p.pid')).toEqual(['process'])
    expect(scan("import { pid } from 'node:process'")).toEqual(['node:process'])
    expect(scan('const o = { process: 1 }; o.process')).toEqual([])
  })
  it('exempts process.* only inside the exact guard (condition or then-branch)', () => {
    const real = "import { pathToFileURL } from 'node:url'\nif (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) { void process.argv; process.exit(2) }\n"
    expect(scan(real)).toEqual([])
    expect(scan(real + 'process.pid')).toEqual(['process.pid'])
    // else-branch is not the guard
    expect(scan("import { pathToFileURL } from 'node:url'\nif (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) { 1 } else { process.pid }")).toEqual(['process.pid'])
    // an extra disjunct is a different condition
    expect(scan("import { pathToFileURL } from 'node:url'\nif (import.meta.url === pathToFileURL(process.argv[1] ?? '').href || process.argv[1]) { process.pid }")).toEqual(['process.argv', 'process.pid'])
    // a shadowed pathToFileURL
    expect(scan("const pathToFileURL = (s) => ({ href: s })\nif (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) { process.pid }")).toEqual(['process.argv', 'process.pid'])
  })
  it('parses .ts helpers as TypeScript', () => {
    expect(scan('export const f = (x: number): number => x + Date.now()', 'h.ts')).toEqual(['Date'])
  })
})

// SCHEDULING METADATA: `solo` says a spec must not share the machine with another spec of the same run (cache follow-ups, Item 2).
describe('solo classification', () => {
  const single = (sql: string) => ({ arms: [{ kind: 'single', sql }] })
  it.each([
    "dblink_connect('x')", 'dblink_exec(1)', 'select pg_sleep(1)', "PG_SLEEP_FOR('1s')", 'select clock_timestamp()', 'set statement_timeout = 1', 'SET LOCAL lock_timeout=1',
    'from pg_stat_activity', 'pg_advisory_lock(1)', 'pg_advisory_xact_lock(1)', 'from pg_locks', 'pg_blocking_pids(1)', 'pg_terminate_backend(1)',
    'pg_cancel_backend(1)', 'set deadlock_timeout=1', 'set transaction_timeout=1', 'set idle_in_transaction_session_timeout=1', "pg_notify('a','b')", 'LISTEN chan', 'NOTIFY chan',
  ])('SQL %s is solo', (sql) => {
    expect(classifySolo(single(`select 1; ${sql}; select 2;`))).toBe(true)
  })
  it('only whole words count (a table called "listener" does not), case-insensitively', () => {
    expect(SOLO_PATTERN.test('notifying')).toBe(false)
    expect(SOLO_PATTERN.test('create table listener(id int)')).toBe(false)
    expect(SOLO_PATTERN.test('Listen')).toBe(true)
  })
  it('a plain spec is not solo', () => {
    expect(classifySolo(single('create table t(); insert into t default values; select count(*) from t;'))).toBe(false)
  })
  it('a race arm is solo whatever its SQL says; so is every sql field (pre, check, s1, s2) and the SOLO export', () => {
    expect(classifySolo({ arms: [{ kind: 'race', race: { s1: 'select 1', s2: 'select 2' }, pre: 'select 1', check: 'select 1' }] })).toBe(true)
    expect(classifySolo({ arms: [{ kind: 'single', sql: 'select 1' }, { kind: 'single', sql: 'select pg_sleep(1)' }] })).toBe(true)
    expect(classifySolo({ arms: [{ kind: 'single', pre: 'select 1', check: 'select dblink(1)' }] })).toBe(true)
    expect(classifySolo({ arms: [{ kind: 'single', race: { s1: 'select 1', s2: 'select listen' } }] })).toBe(true)
    expect(classifySolo(single('select 1'), { soloExport: true })).toBe(true)
    expect(classifySolo(single('select 1'), { soloExport: false })).toBe(false)
    expect(classifySolo(single('select 1'), { soloExport: 'yes' })).toBe(false) // only a real `true` opts in
  })
  it('an assembly it cannot read fails closed', () => {
    expect(classifySolo(null)).toBe(true)
    expect(classifySolo({})).toBe(true)
  })

  it('the real tracer: plain => not solo; SOLO export, a race arm and pg_sleep in the check => solo', async () => {
    const t = async (c: string) => { const r = await trace(fixture(c)); expect(r.ok).toBe(true); return r.ok ? r.solo : null }
    expect(await t('plain')).toBe(false)
    expect(await t('solo-export')).toBe(true)
    expect(await t('race-arm')).toBe(true)
    expect(await t('sleep-sql')).toBe(true)
  })
})
