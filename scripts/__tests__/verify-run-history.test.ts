import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appendHistory, buildHistoryLine, historyPath } from '../lib/verify-run-history.mjs'
import { release, tryAcquire } from '../pipeline/lib/locks.mjs'
import { runVerify } from '../verify.mjs'

// Every verify run appends one JSON line to a machine-wide history file so the Command Centre can count all runs per day
// (a worktree's .verify/report.json keeps only its last). The keys are read by another repo, so they are pinned here.

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'verify-history-')); dirs.push(d); return d }
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true }, get text() { return s } } }
const PATH_ENV = { PATH: process.env.PATH as string }
const lines = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))

const report = (over: Record<string, unknown> = {}) => ({
  version: 1,
  mode: 'full',
  ok: true,
  startedAt: '2026-10-20T01:00:00.000Z',
  finishedAt: '2026-10-20T01:00:05.500Z',
  git: { head: 'a'.repeat(40) },
  steps: [
    { name: 'lint', status: 'pass', durationMs: 1200, command: 'npm run lint', exitCode: 0, errorExcerpt: '' },
    { name: 'sql-arms', status: 'skipped', durationMs: 3, skipKind: 'local', skipReason: 'nothing changed', skipCheck: 'cache hit', command: 'x', exitCode: null, errorExcerpt: '' },
  ],
  ...over,
})
const OPTS = { project: 'eaglewatch', dir: '/work/tree', exitCode: 0 }

describe('buildHistoryLine', () => {
  it('has exactly the agreed keys and values', () => {
    const o = JSON.parse(buildHistoryLine(report(), OPTS))
    expect(Object.keys(o)).toEqual(['v', 'project', 'dir', 'head', 'mode', 'ok', 'exitCode', 'startedAt', 'finishedAt', 'durationMs', 'steps', 'sqlArms', 'warnings', 'warningCount'])
    expect(o).toMatchObject({ v: 1, project: 'eaglewatch', dir: '/work/tree', head: 'a'.repeat(40), mode: 'full', ok: true, exitCode: 0, durationMs: 5500 })
    expect(o.steps).toEqual([{ name: 'lint', status: 'pass', durationMs: 1200 }, { name: 'sql-arms', status: 'skipped', durationMs: 3 }])
  })

  it('extracts the sql-arms step, or null when it is absent', () => {
    expect(JSON.parse(buildHistoryLine(report(), OPTS)).sqlArms).toEqual({ status: 'skipped', durationMs: 3, skipReason: 'nothing changed', skipCheck: 'cache hit' })
    const none = JSON.parse(buildHistoryLine(report({ steps: [{ name: 'lint', status: 'pass', durationMs: 1 }] }), OPTS))
    expect(none.sqlArms).toBeNull()
    const ran = JSON.parse(buildHistoryLine(report({ steps: [{ name: 'sql-arms', status: 'pass', durationMs: 900000 }] }), OPTS))
    expect(ran.sqlArms).toEqual({ status: 'pass', durationMs: 900000, skipReason: null, skipCheck: null })
  })

  it('head is null without git; error appears only when set; both are cut to 300 chars', () => {
    const o = JSON.parse(buildHistoryLine(report({ git: { head: null } }), OPTS))
    expect(o.head).toBeNull()
    expect('error' in o).toBe(false)
    const long = 'x'.repeat(1000)
    const e = JSON.parse(buildHistoryLine(report({ ok: false, error: long, steps: [{ name: 'sql-arms', status: 'skipped', durationMs: 0, skipReason: long, skipCheck: long }] }), { ...OPTS, exitCode: 2 }))
    expect(e).toMatchObject({ ok: false, exitCode: 2 })
    expect(e.error).toHaveLength(300)
    expect(e.sqlArms.skipReason).toHaveLength(300)
    expect(e.sqlArms.skipCheck).toHaveLength(300)
  })

  it('stays under 4000 bytes: a huge step list falls back to steps: []', () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ name: `step-${i}`, status: 'pass', durationMs: i }))
    const line = buildHistoryLine(report({ steps: [...many, { name: 'sql-arms', status: 'pass', durationMs: 1 }] }), OPTS)
    expect(Buffer.byteLength(line)).toBeLessThan(4000)
    const o = JSON.parse(line)
    expect(o.steps).toEqual([])
    expect(o.sqlArms.status).toBe('pass') // the fallback only drops steps
  })

  describe('warnings', () => {
    const warn = (i: number, message = `flaky: "t${i}" (a.test.ts) needed 1 retry to pass`) => ({ step: 'unit', message })

    it('records step + message and the count', () => {
      const o = JSON.parse(buildHistoryLine(report({ warnings: [warn(1), { step: 'lint', message: 'slow' }] }), OPTS))
      expect(o.warnings).toEqual([warn(1), { step: 'lint', message: 'slow' }])
      expect(o.warningCount).toBe(2)
    })

    it('cuts each message to 300 chars', () => {
      const o = JSON.parse(buildHistoryLine(report({ warnings: [warn(1, 'x'.repeat(1000))] }), OPTS))
      expect(o.warnings[0].message).toHaveLength(300)
    })

    it('keeps the first 20 and counts all of them', () => {
      const all = Array.from({ length: 25 }, (_, i) => warn(i, `w${i}`))
      const o = JSON.parse(buildHistoryLine(report({ warnings: all }), OPTS))
      expect(o.warnings).toHaveLength(20)
      expect(o.warnings.map((w: { message: string }) => w.message)).toEqual(all.slice(0, 20).map((w) => w.message))
      expect(o.warningCount).toBe(25)
    })

    it.each([['missing', undefined], ['not an array', 'oops']])('is [] and 0 when warnings are %s', (_n, warnings) => {
      const o = JSON.parse(buildHistoryLine(report({ warnings }), OPTS))
      expect(o.warnings).toEqual([])
      expect(o.warningCount).toBe(0)
    })

    it('drops only the warnings list when that is enough to fit, keeping warningCount and steps', () => {
      const long = Array.from({ length: 20 }, (_, i) => warn(i, 'm'.repeat(300))) // ~6 KB of warnings
      const line = buildHistoryLine(report({ warnings: long }), OPTS)
      expect(Buffer.byteLength(line)).toBeLessThan(4000)
      const o = JSON.parse(line)
      expect(o.warnings).toEqual([])
      expect(o.warningCount).toBe(20)
      expect(o.steps).toHaveLength(2)
    })

    it('drops the steps too when the warnings list alone is not enough', () => {
      const many = Array.from({ length: 400 }, (_, i) => ({ name: `step-${i}`, status: 'pass', durationMs: i }))
      const line = buildHistoryLine(report({ steps: many, warnings: [warn(1), warn(2)] }), OPTS)
      expect(Buffer.byteLength(line)).toBeLessThan(4000)
      const o = JSON.parse(line)
      expect(o.steps).toEqual([])
      expect(o.warnings).toEqual([])
      expect(o.warningCount).toBe(2)
    })
  })
})

describe('historyPath', () => {
  it('prefers the override, then VERIFY_RUN_HISTORY, then $HOME/.claude/pipeline-state/verify-runs.jsonl', () => {
    expect(historyPath({ HOME: '/h', VERIFY_RUN_HISTORY: '/v.jsonl' }, '/o.jsonl')).toBe('/o.jsonl')
    expect(historyPath({ HOME: '/h', VERIFY_RUN_HISTORY: '/v.jsonl' })).toBe('/v.jsonl')
    expect(historyPath({ HOME: '/h' })).toBe(join('/h', '.claude', 'pipeline-state', 'verify-runs.jsonl'))
  })
  it('is null when disabled or unplaceable', () => {
    expect(historyPath({ HOME: '/h', CI: 'true' }, '/o.jsonl')).toBeNull()
    expect(historyPath({ HOME: '/h', VERIFY_RUN_HISTORY: 'off' }, '/o.jsonl')).toBeNull()
    expect(historyPath({})).toBeNull()
  })
})

describe('appendHistory', () => {
  it('creates the folder and appends one line per call', () => {
    const file = join(tmp(), 'deep', 'verify-runs.jsonl')
    appendHistory(file, '{"a":1}')
    appendHistory(file, '{"a":2}')
    expect(readFileSync(file, 'utf8')).toBe('{"a":1}\n{"a":2}\n')
  })

  it('moves a file over maxBytes to <file>.1 (replacing an old .1) and starts a fresh file', () => {
    const file = join(tmp(), 'h.jsonl')
    const lockDir = tmp()
    writeFileSync(`${file}.1`, 'old generation\n')
    appendHistory(file, 'x'.repeat(50), { maxBytes: 100, lockDir }) // 51 bytes: no rotation
    appendHistory(file, 'y'.repeat(60), { maxBytes: 100, lockDir }) // 51 + 61 = 112 > 100 after this one
    expect(existsSync(`${file}.1`)).toBe(true)
    expect(readFileSync(`${file}.1`, 'utf8')).toBe('old generation\n') // not rotated yet
    appendHistory(file, 'z', { maxBytes: 100, lockDir }) // file is 112 bytes: rotates first
    expect(readFileSync(`${file}.1`, 'utf8')).toBe(`${'x'.repeat(50)}\n${'y'.repeat(60)}\n`)
    expect(readFileSync(file, 'utf8')).toBe('z\n')
  })

  it('a second writer that saw the big file before another writer rotated it does not rotate again (the old generation survives)', () => {
    const file = join(tmp(), 'h.jsonl')
    const lockDir = tmp()
    const old = `${'o'.repeat(150)}\n`
    writeFileSync(file, old)
    // Writer B has seen the big file; before it takes the lock, writer A rotates and appends to a fresh file.
    appendHistory(file, 'B-line', {
      maxBytes: 100,
      lockDir,
      hooks: { afterSizeCheck: () => appendHistory(file, 'A-line', { maxBytes: 100, lockDir }) },
    })
    expect(readFileSync(`${file}.1`, 'utf8')).toBe(old) // not replaced by A's near-empty file
    expect(readFileSync(file, 'utf8')).toBe('A-line\nB-line\n')
  })

  it('does not rotate while another writer holds the rotation lock, but still appends', () => {
    const file = join(tmp(), 'h.jsonl')
    const lockDir = tmp()
    const big = `${'o'.repeat(150)}\n`
    writeFileSync(file, big)
    const held = tryAcquire('verify-run-history', { dir: lockDir })
    expect(held.acquired).toBe(true)
    try {
      appendHistory(file, 'next', { maxBytes: 100, lockDir })
    } finally {
      release(held.lock!)
    }
    expect(existsSync(`${file}.1`)).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(`${big}next\n`)
    appendHistory(file, 'after', { maxBytes: 100, lockDir }) // lock free again: the next run rotates
    expect(readFileSync(`${file}.1`, 'utf8')).toBe(`${big}next\n`)
    expect(readFileSync(file, 'utf8')).toBe('after\n')
  })

  it('releases the rotation lock afterwards', () => {
    const file = join(tmp(), 'h.jsonl')
    const lockDir = tmp()
    writeFileSync(file, 'o'.repeat(150))
    appendHistory(file, 'x', { maxBytes: 100, lockDir })
    const again = tryAcquire('verify-run-history', { dir: lockDir })
    expect(again.acquired).toBe(true)
    release(again.lock!)
  })

  it('throws when the folder cannot be made (parent is a file)', () => {
    const d = tmp()
    writeFileSync(join(d, 'blocker'), 'x')
    expect(() => appendHistory(join(d, 'blocker', 'h.jsonl'), '{}')).toThrow()
  })
})

describe('runVerify writes the history', () => {
  const CONFIG = 'version: 1\nproject: history-test\ndefault_branch: main\nverify:\n  full: node scripts/verify.mjs\n  quick: node scripts/verify.mjs --quick\n  expected_steps: [a, b]\n'
  async function run(steps: unknown[], argv: string[], extra: { historyFile?: string; env?: Record<string, string> } = {}) {
    const dir = tmp()
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(join(dir, '.claude', 'pipeline.yml'), CONFIG)
    const err = sink()
    const r = await runVerify({ argv, cwd: dir, env: { ...PATH_ENV, ...extra.env }, steps, lockDir: join(dir, 'locks'), historyFile: extra.historyFile, out: sink(), err })
    return { ...r, dir, err: err.text }
  }

  it('two runs append two lines; a failing step gives ok:false, exitCode 1; quick and full modes are recorded', async () => {
    const history = join(tmp(), 'runs.jsonl')
    const steps = [{ name: 'a', cmd: 'true', quick: true }, { name: 'b', cmd: 'true' }]
    const first = await run(steps, ['--quick'], { historyFile: history })
    const second = await run([{ name: 'a', cmd: 'exit 3' }, { name: 'b', cmd: 'true' }], [], { historyFile: history })
    expect(first.exitCode).toBe(0)
    expect(second.exitCode).toBe(1)
    const [l1, l2] = lines(history)
    expect(lines(history)).toHaveLength(2)
    expect(l1).toMatchObject({ v: 1, project: 'history-test', dir: first.dir, mode: 'quick', ok: true, exitCode: 0, sqlArms: null })
    expect(l1.steps.map((s: { name: string }) => s.name)).toEqual(['a'])
    expect(l2).toMatchObject({ project: 'history-test', dir: second.dir, mode: 'full', ok: false, exitCode: 1 })
    expect(l2.steps.map((s: { status: string }) => s.status)).toEqual(['fail', 'not-run'])
    expect(l1.startedAt).toBe(first.report!.startedAt)
    expect(l1.durationMs).toBe(Date.parse(first.report!.finishedAt!) - Date.parse(first.report!.startedAt))
    expect(first.err).toBe('')
  })

  it('records a refused run (exit 2) with its error', async () => {
    const history = join(tmp(), 'runs.jsonl')
    const r = await run([{ name: 'a', cmd: 'true' }], [], { historyFile: history, env: { DATABASE_URL: 'postgres://u:p@db.example.com:5432/postgres' } })
    expect(r.exitCode).toBe(2)
    expect(lines(history)[0]).toMatchObject({ ok: false, exitCode: 2 })
    expect(lines(history)[0].error).toContain('DATABASE_URL')
  })

  it('VERIFY_RUN_HISTORY and HOME place the file when there is no override', async () => {
    const home = tmp()
    await run([{ name: 'a', cmd: 'true' }], [], { env: { HOME: home } })
    expect(lines(join(home, '.claude', 'pipeline-state', 'verify-runs.jsonl'))).toHaveLength(1)
    const custom = join(tmp(), 'custom.jsonl')
    await run([{ name: 'a', cmd: 'true' }], [], { env: { HOME: home, VERIFY_RUN_HISTORY: custom } })
    expect(lines(custom)).toHaveLength(1)
    expect(lines(join(home, '.claude', 'pipeline-state', 'verify-runs.jsonl'))).toHaveLength(1)
  })

  it.each([
    ['CI is set', { CI: 'true' }],
    ['VERIFY_RUN_HISTORY is off', { VERIFY_RUN_HISTORY: 'off' }],
  ])('writes nothing when %s', async (_n, env) => {
    const history = join(tmp(), 'runs.jsonl')
    const home = tmp()
    const r = await run([{ name: 'a', cmd: 'true' }], [], { historyFile: history, env: { HOME: home, ...env } })
    expect(r.exitCode).toBe(0)
    expect(existsSync(history)).toBe(false)
    expect(existsSync(join(home, '.claude'))).toBe(false)
  })

  it('writes nothing when there is no override, no VERIFY_RUN_HISTORY and no HOME', async () => {
    const r = await run([{ name: 'a', cmd: 'true' }], [])
    expect(r.exitCode).toBe(0)
    expect(r.err).toBe('')
  })

  it('an unwritable history file warns on stderr and changes neither the exit code nor the report', async () => {
    const d = tmp()
    writeFileSync(join(d, 'blocker'), 'x')
    const r = await run([{ name: 'a', cmd: 'true' }], [], { historyFile: join(d, 'blocker', 'h.jsonl') })
    expect(r.exitCode).toBe(0)
    expect(r.report!.ok).toBe(true)
    expect(r.err).toMatch(/^verify: run history not written: .+\n$/)
    expect(statSync(join(r.dir, '.verify', 'report.json')).size).toBeGreaterThan(0)
  })
})
