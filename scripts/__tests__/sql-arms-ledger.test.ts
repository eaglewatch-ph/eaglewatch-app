import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { acquire, release } from '../pipeline/lib/locks.mjs'
import {
  ABANDON_AFTER_MS,
  LEDGER_KEEP_MS,
  LedgerError,
  beginAttempt,
  cacheDir,
  endAttempt,
  ledgerLockName,
  newAttemptId,
  pruneLedger,
  readLedger,
} from '../lib/sql-arms-attempts.mjs'

const run = promisify(execFile)
const SPEC = 'a-spec.mjs'
const ME = 'test-machine-0001'
const NOW = Date.parse('2026-10-19T00:00:00Z')
const iso = (t: number) => new Date(t).toISOString()
const id = (n: number) => n.toString(16).padStart(32, '0')

let dir: string
let env: NodeJS.ProcessEnv
const ledgerDir = () => join(dir, 'ledger', SPEC)
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const state = () => readJson(join(ledgerDir(), 'state.json'))
const record = (attemptId: string) => readJson(join(ledgerDir(), `${attemptId}.json`))
const putState = (s: object) => {
  mkdirSync(ledgerDir(), { recursive: true })
  writeFileSync(join(ledgerDir(), 'state.json'), JSON.stringify(s))
}
function putRecord(over: Record<string, unknown> & { attemptId: string }) {
  mkdirSync(ledgerDir(), { recursive: true })
  const r = { v: 1, spec: SPEC, startSeq: 1, endSeq: null, outcome: 'running', execHash: null, pid: process.pid, machineId: ME, startedAt: iso(NOW), endedAt: null, worktree: '/x', ...over }
  writeFileSync(join(ledgerDir(), `${over.attemptId}.json`), JSON.stringify(r))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sql-arms-ledger-'))
  env = { SQLARMS_CACHE_DIR: dir, PIPELINE_MACHINE_ID: ME } as unknown as NodeJS.ProcessEnv
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('attempt ledger: BEGIN / END', () => {
  it('1. BEGIN then END pass records both sequence numbers', async () => {
    const a = newAttemptId()
    const b = await beginAttempt({ spec: SPEC, attemptId: a, worktree: '/w' }, { env })
    expect(b).toEqual({ attemptId: a, startSeq: 1 })
    const e = await endAttempt({ spec: SPEC, attemptId: a, outcome: 'pass', execHash: 'h' }, { env })
    expect(e).toEqual({ endSeq: 2 })
    expect(record(a)).toMatchObject({ outcome: 'pass', startSeq: 1, endSeq: 2, execHash: 'h', machineId: ME, worktree: '/w' })
    expect(state()).toMatchObject({ seq: 2, revokedSeq: 0 })
  })

  it('2. a fail or interrupted END revokes up to its endSeq', async () => {
    for (const outcome of ['fail', 'interrupted'] as const) {
      const a = newAttemptId()
      await beginAttempt({ spec: SPEC, attemptId: a }, { env })
      const { endSeq } = await endAttempt({ spec: SPEC, attemptId: a, outcome }, { env })
      expect(state().revokedSeq).toBe(endSeq)
    }
  })

  it('3. clock rollback cannot sort a failure below an earlier pass', async () => {
    const a = newAttemptId()
    const b = newAttemptId()
    await beginAttempt({ spec: SPEC, attemptId: a }, { env, now: () => 1000 })
    await endAttempt({ spec: SPEC, attemptId: a, outcome: 'pass' }, { env, now: () => 1000 })
    await beginAttempt({ spec: SPEC, attemptId: b }, { env, now: () => 10 })
    await endAttempt({ spec: SPEC, attemptId: b, outcome: 'fail' }, { env, now: () => 10 })
    expect(record(b).endSeq).toBe(4)
    expect(record(b).endSeq).toBeGreaterThan(record(a).startSeq)
    expect(state().revokedSeq).toBe(4)
  })

  it('4. two failures ended in either order leave revokedSeq at the larger endSeq; a later pass never lowers it', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      const ids = [newAttemptId(), newAttemptId()]
      for (const i of ids) await beginAttempt({ spec: SPEC, attemptId: i }, { env })
      const ends = []
      for (const o of order) ends.push((await endAttempt({ spec: SPEC, attemptId: ids[o], outcome: 'fail' }, { env })).endSeq)
      expect(state().revokedSeq).toBe(Math.max(...ends))
      const c = newAttemptId()
      await beginAttempt({ spec: SPEC, attemptId: c }, { env })
      await endAttempt({ spec: SPEC, attemptId: c, outcome: 'pass' }, { env })
      expect(state().revokedSeq).toBe(Math.max(...ends))
    }
  })

  it('5. four processes hammering one spec get unique sequence numbers', async () => {
    const lib = pathToFileURL(join(__dirname, '..', 'lib', 'sql-arms-attempts.mjs')).href
    const code = `
      import { beginAttempt, endAttempt, newAttemptId } from ${JSON.stringify(lib)}
      for (let i = 0; i < 10; i++) {
        const attemptId = newAttemptId()
        await beginAttempt({ spec: ${JSON.stringify(SPEC)}, attemptId })
        await endAttempt({ spec: ${JSON.stringify(SPEC)}, attemptId, outcome: 'pass' })
      }`
    // execFile's timeout kills a stuck child, so nothing is left running whatever happens.
    await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, ['--input-type=module', '-e', code], { env: { ...env, PATH: process.env.PATH ?? '' }, timeout: 90_000 })))
    const seqs: number[] = []
    for (const f of readdirSync(ledgerDir())) {
      if (f === 'state.json' || !f.endsWith('.json')) continue
      const r = readJson(join(ledgerDir(), f))
      seqs.push(r.startSeq, r.endSeq)
    }
    expect(seqs).toHaveLength(80)
    expect(new Set(seqs).size).toBe(80)
    expect(Math.max(...seqs)).toBe(80)
    expect(state().seq).toBe(80)
  }, 120_000)
})

describe('attempt ledger: readLedger conversions', () => {
  it('6. a running record whose pid is dead on this machine is abandoned', async () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid as number
    putRecord({ attemptId: id(1), startSeq: 1, pid: dead })
    putState({ v: 1, seq: 1, revokedSeq: 0 })
    const r = await readLedger(SPEC, { env, now: () => NOW })
    expect(r).toMatchObject({ ok: true, running: [], revokedSeq: 2 })
    expect(record(id(1))).toMatchObject({ outcome: 'abandoned', endSeq: 2 })
  })

  it('7. pid reuse: a live pid with a recent start stays running', async () => {
    putRecord({ attemptId: id(1), pid: process.pid })
    putState({ v: 1, seq: 1, revokedSeq: 0 })
    const r = await readLedger(SPEC, { env, now: () => NOW + 1000 })
    expect(r).toMatchObject({ ok: true, running: [id(1)], revokedSeq: 0 })
    expect(record(id(1)).outcome).toBe('running')
  })

  it('8. an old running record is abandoned even with a live pid', async () => {
    putRecord({ attemptId: id(1), pid: process.pid })
    putState({ v: 1, seq: 1, revokedSeq: 0 })
    const r = await readLedger(SPEC, { env, now: () => NOW + ABANDON_AFTER_MS + 1 })
    expect(r).toMatchObject({ ok: true, running: [], revokedSeq: 2 })
    expect(record(id(1)).outcome).toBe('abandoned')
  })

  it('9. another machine\'s record is judged by age only', async () => {
    putRecord({ attemptId: id(1), machineId: 'some-other-machine' })
    putState({ v: 1, seq: 1, revokedSeq: 0 })
    const never = () => false
    const recent = await readLedger(SPEC, { env, now: () => NOW + 1000, isAlive: never })
    expect(recent).toMatchObject({ ok: true, running: [id(1)], revokedSeq: 0 })
    const old = await readLedger(SPEC, { env, now: () => NOW + ABANDON_AFTER_MS + 1, isAlive: never })
    expect(old).toMatchObject({ ok: true, running: [], revokedSeq: 2 })
  })

  it('10. a malformed record is quarantined and counts as a failure', async () => {
    mkdirSync(ledgerDir(), { recursive: true })
    writeFileSync(join(ledgerDir(), 'deadbeef.json'), '{not json')
    putState({ v: 1, seq: 3, revokedSeq: 0 })
    const r = await readLedger(SPEC, { env, now: () => NOW })
    expect(r.ok).toBe(true)
    expect(r.ok && r.revokedSeq).toBeGreaterThan(3)
    expect(existsSync(join(ledgerDir(), 'quarantine', 'deadbeef.json'))).toBe(true)
    expect(existsSync(join(ledgerDir(), 'deadbeef.json'))).toBe(false)
    const b = await beginAttempt({ spec: SPEC }, { env })
    expect(b.startSeq).toBeGreaterThan(r.ok ? r.revokedSeq : 0)
  })

  it('10b. a parseable terminal record with no usable endSeq is quarantined and revokes an earlier pass', async () => {
    const a = newAttemptId()
    const b = await beginAttempt({ spec: SPEC, attemptId: a }, { env })
    await endAttempt({ spec: SPEC, attemptId: a, outcome: 'pass', execHash: 'h' }, { env })
    putRecord({ attemptId: id(3), startSeq: 3, endSeq: null, outcome: 'fail' })
    putState({ v: 1, seq: 3, revokedSeq: 0 })
    const r = await readLedger(SPEC, { env, now: () => NOW })
    expect(r.ok).toBe(true)
    expect(r.ok && r.revokedSeq).toBeGreaterThanOrEqual(b.startSeq as number)
    expect(r.ok && r.revokedSeq).toBeGreaterThan(3)
    expect(existsSync(join(ledgerDir(), 'quarantine', `${id(3)}.json`))).toBe(true)
    expect(existsSync(join(ledgerDir(), `${id(3)}.json`))).toBe(false)
  })

  it.each([
    ['a terminal record with a non-integer endSeq', { outcome: 'fail', startSeq: 3, endSeq: 4.5 }],
    ['a terminal record with a string endSeq', { outcome: 'pass', startSeq: 3, endSeq: '4' }],
    ['a terminal record with endSeq below startSeq', { outcome: 'interrupted', startSeq: 5, endSeq: 4 }],
    ['an abandoned record with no endSeq', { outcome: 'abandoned', startSeq: 3, endSeq: null }],
    ['a running record with an integer endSeq', { outcome: 'running', startSeq: 3, endSeq: 4 }],
  ])('10c. %s is quarantined and counts as a failure', async (_label, over) => {
    putRecord({ attemptId: id(7), ...over })
    putState({ v: 1, seq: 5, revokedSeq: 0 })
    const r = await readLedger(SPEC, { env, now: () => NOW })
    expect(r.ok).toBe(true)
    expect(r.ok && r.revokedSeq).toBeGreaterThan(5)
    expect(existsSync(join(ledgerDir(), 'quarantine', `${id(7)}.json`))).toBe(true)
  })

  it('11. lost state is rebuilt above every number found, everything revoked', async () => {
    mkdirSync(join(dir, 'passes'), { recursive: true })
    writeFileSync(join(dir, 'passes', 'k.json'), JSON.stringify({ spec: SPEC, startSeq: 50 }))
    const r = await readLedger(SPEC, { env, now: () => NOW })
    expect(r).toMatchObject({ ok: true, revokedSeq: 50 })
    expect((await beginAttempt({ spec: SPEC }, { env })).startSeq).toBe(51)
  })

  it('12. a corrupt state.json is rebuilt the same way', async () => {
    mkdirSync(join(dir, 'passes'), { recursive: true })
    writeFileSync(join(dir, 'passes', 'k.json'), JSON.stringify({ spec: SPEC, startSeq: 50 }))
    mkdirSync(ledgerDir(), { recursive: true })
    writeFileSync(join(ledgerDir(), 'state.json'), 'garbage')
    expect(await readLedger(SPEC, { env, now: () => NOW })).toMatchObject({ ok: true, revokedSeq: 50 })
    expect((await beginAttempt({ spec: SPEC }, { env })).startSeq).toBe(51)
  })
})

describe('attempt ledger: failing closed', () => {
  it('13. BEGIN throws LedgerError when a live holder keeps the lock past waitMs', async () => {
    mkdirSync(join(dir, 'locks'), { recursive: true })
    const holdOpts = { waitMs: 1000, pollMs: 20, dir: join(dir, 'locks') } // not a literal at the call: acquire's inferred type omits `dir`
    const lock = await acquire(ledgerLockName(SPEC), holdOpts)
    try {
      await expect(beginAttempt({ spec: SPEC }, { env, waitMs: 200 })).rejects.toBeInstanceOf(LedgerError)
    } finally {
      release(lock)
    }
  })

  it('14. BEGIN throws LedgerError when the cache dir cannot be created', async () => {
    writeFileSync(join(dir, 'a-file'), 'x')
    const bad = { ...env, SQLARMS_CACHE_DIR: join(dir, 'a-file', 'cache') } // mkdir under a regular file => ENOTDIR, whoever runs this
    await expect(beginAttempt({ spec: SPEC }, { env: bad })).rejects.toBeInstanceOf(LedgerError)
    expect(await readLedger(SPEC, { env: bad })).toMatchObject({ ok: false })
  })

  it('15. CI: BEGIN resolves with no sequence number and writes nothing; END is a no-op', async () => {
    const ci = { ...env, CI: 'true' }
    const b = await beginAttempt({ spec: SPEC }, { env: ci })
    expect(b.startSeq).toBeNull()
    expect(b.attemptId).toMatch(/^[0-9a-f]{32}$/)
    expect(await endAttempt({ spec: SPEC, attemptId: b.attemptId, outcome: 'pass' }, { env: ci })).toEqual({ endSeq: null })
    expect(readdirSync(dir)).toEqual([])
  })

  it('16. prune drops a 31-day-old failure but keeps revokedSeq and any running record', async () => {
    putRecord({ attemptId: id(1), startSeq: 6, endSeq: 7, outcome: 'fail', endedAt: iso(NOW - LEDGER_KEEP_MS - 24 * 3600e3) })
    putRecord({ attemptId: id(2), startSeq: 8, outcome: 'running', startedAt: iso(NOW - LEDGER_KEEP_MS - 24 * 3600e3) })
    putRecord({ attemptId: id(3), startSeq: 9, endSeq: 10, outcome: 'pass', endedAt: iso(NOW) })
    putState({ v: 1, seq: 10, revokedSeq: 7 })
    await pruneLedger(SPEC, { env, now: () => NOW })
    expect(existsSync(join(ledgerDir(), `${id(1)}.json`))).toBe(false)
    expect(existsSync(join(ledgerDir(), `${id(2)}.json`))).toBe(true)
    expect(existsSync(join(ledgerDir(), `${id(3)}.json`))).toBe(true)
    expect(state()).toMatchObject({ seq: 10, revokedSeq: 7 })
  })
})

describe('attempt ledger: records are the source of truth', () => {
  it('17. a crash after the fail record but before state.json is repaired', async () => {
    putState({ v: 1, seq: 4, revokedSeq: 0 })
    putRecord({ attemptId: id(1), startSeq: 8, endSeq: 9, outcome: 'fail', endedAt: iso(NOW) })
    expect(await readLedger(SPEC, { env, now: () => NOW })).toMatchObject({ ok: true, revokedSeq: 9 })
    expect((await beginAttempt({ spec: SPEC }, { env })).startSeq).toBe(10)
  })

  it('17b. the same repair happens on the next BEGIN/END without a read', async () => {
    putState({ v: 1, seq: 4, revokedSeq: 0 })
    putRecord({ attemptId: id(1), startSeq: 8, endSeq: 9, outcome: 'fail', endedAt: iso(NOW) })
    const a = newAttemptId()
    expect((await beginAttempt({ spec: SPEC, attemptId: a }, { env })).startSeq).toBe(10)
    await endAttempt({ spec: SPEC, attemptId: a, outcome: 'pass' }, { env })
    expect(state()).toMatchObject({ seq: 11, revokedSeq: 9 })
  })

  it('18. a crash after the abandon conversion but before state.json is repaired', async () => {
    putState({ v: 1, seq: 4, revokedSeq: 0 })
    putRecord({ attemptId: id(1), startSeq: 8, endSeq: 9, outcome: 'abandoned', endedAt: iso(NOW) })
    expect(await readLedger(SPEC, { env, now: () => NOW })).toMatchObject({ ok: true, revokedSeq: 9 })
    expect((await beginAttempt({ spec: SPEC }, { env })).startSeq).toBe(10)
  })

  it('19. a crash between the synthetic quarantine record and the rename keeps the revocation, then finishes', async () => {
    mkdirSync(ledgerDir(), { recursive: true })
    writeFileSync(join(ledgerDir(), 'deadbeef.json'), '{not json')
    putState({ v: 1, seq: 4, revokedSeq: 0 })
    putRecord({ attemptId: id(1), startSeq: 5, endSeq: 5, outcome: 'abandoned', quarantined: 'deadbeef.json', endedAt: iso(NOW) })
    const r = await readLedger(SPEC, { env, now: () => NOW })
    expect(r).toMatchObject({ ok: true })
    expect(r.ok && r.revokedSeq).toBeGreaterThanOrEqual(5)
    expect(existsSync(join(ledgerDir(), 'quarantine', 'deadbeef.json'))).toBe(true)
  })

  it('19b. quarantine writes the synthetic record before it moves the file', async () => {
    mkdirSync(ledgerDir(), { recursive: true })
    writeFileSync(join(ledgerDir(), 'deadbeef.json'), '{not json')
    putState({ v: 1, seq: 4, revokedSeq: 0 })
    const r = await readLedger(SPEC, { env, now: () => NOW })
    const synthetic = Object.values(r.ok ? r.records : {}).filter((x: any) => x.quarantined === 'deadbeef.json')
    expect(synthetic).toHaveLength(1)
    expect(synthetic[0]).toMatchObject({ outcome: 'abandoned', startSeq: 5, endSeq: 5 })
    expect(state()).toMatchObject({ seq: 5, revokedSeq: 5 })
  })

  it('20. an attempt id already used (active or completed) is refused and nothing is written', async () => {
    const a = newAttemptId()
    await beginAttempt({ spec: SPEC, attemptId: a }, { env })
    const before = { s: readFileSync(join(ledgerDir(), 'state.json'), 'utf8'), r: readFileSync(join(ledgerDir(), `${a}.json`), 'utf8') }
    await expect(beginAttempt({ spec: SPEC, attemptId: a }, { env })).rejects.toBeInstanceOf(LedgerError)
    await endAttempt({ spec: SPEC, attemptId: a, outcome: 'pass' }, { env })
    const done = { s: readFileSync(join(ledgerDir(), 'state.json'), 'utf8'), r: readFileSync(join(ledgerDir(), `${a}.json`), 'utf8') }
    expect(done.r).not.toBe(before.r)
    await expect(beginAttempt({ spec: SPEC, attemptId: a }, { env })).rejects.toBeInstanceOf(LedgerError)
    expect(readFileSync(join(ledgerDir(), 'state.json'), 'utf8')).toBe(done.s)
    expect(readFileSync(join(ledgerDir(), `${a}.json`), 'utf8')).toBe(done.r)
  })

  it('21. CI: readLedger and pruneLedger touch no disk at all', async () => {
    const root = join(dir, 'never-created')
    const ci = { SQLARMS_CACHE_DIR: join(root, 'cache'), CI: '1' } as unknown as NodeJS.ProcessEnv // no PIPELINE_MACHINE_ID either: machineId must not be called
    const r = await readLedger(SPEC, { env: ci })
    expect(r).toMatchObject({ ok: false })
    expect(!r.ok && r.why).toMatch(/CI/)
    await pruneLedger(SPEC, { env: ci })
    expect(existsSync(root)).toBe(false)
    expect(cacheDir(ci)).toBe(join(root, 'cache'))
  })
})
