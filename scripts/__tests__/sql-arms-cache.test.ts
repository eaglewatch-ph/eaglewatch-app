import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { beginAttempt, endAttempt, executionHash, assembleArms, newAttemptId, payloadFrom, readLedger } from '../lib/sql-arms-attempts.mjs'
import {
  CACHE_FORMAT,
  CACHE_SHARED_EXCLUDED,
  CACHE_SHARED_INPUTS,
  FUTURE_TOLERANCE_MS,
  MAX_PASSES,
  PASS_TTL_MS,
  PlanError,
  clearCache,
  computeKey,
  fingerprintFiles,
  imageIdOf,
  listSpecs,
  makePlan,
  passCounts,
  prunePasses,
  publishPass,
  readPass,
  specKey,
  traceSpec,
  tsVersion,
  validatePlan,
} from '../lib/sql-arms-cache.mjs'
import { checkSqlArmsDeps } from '../lib/sql-arms-completeness.mjs'
import { SQL_ARMS_DEP_GLOBS, needsSqlArms } from '../lib/sql-arms-deps.mjs'
import { FROZEN_SHARED_INPUTS } from '../lib/sql-arms-frozen.mjs'

const REPO_ROOT = resolve(__dirname, '..', '..')
const FIXTURES = join(__dirname, 'fixtures', 'sql-arms-cache')
const NOW = Date.parse('2026-10-19T12:00:00Z')
const iso = (t: number) => new Date(t).toISOString()
const H = 'a'.repeat(64)
const KEY = 'b'.repeat(64)
const SPEC = 'a.mjs'
const ME = 'test-machine-0001'
const hex = (n: number) => n.toString(16).padStart(64, '0')

let dir: string
let env: NodeJS.ProcessEnv
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sql-arms-cache-'))
  env = { SQLARMS_CACHE_DIR: dir, PIPELINE_MACHINE_ID: ME } as unknown as NodeJS.ProcessEnv
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})
const passFile = (key: string) => join(dir, 'passes', `${key}.json`)
const putPassFile = (key: string, body: unknown) => {
  mkdirSync(join(dir, 'passes'), { recursive: true })
  writeFileSync(passFile(key), typeof body === 'string' ? body : JSON.stringify(body))
}

// ---------------------------------------------------------------------------------------------------------------------
describe('computeKey', () => {
  const base = {
    spec: SPEC,
    inputs: [['b.sql', hex(2)], ['a.sql', hex(1)]],
    exportHash: H,
    shared: [['s2.mjs', hex(4)], ['s1.mjs', hex(3)]],
    imageId: 'sha256:' + 'c'.repeat(64),
    node: { version: 'v24.0.0', platform: 'darwin', arch: 'arm64' },
    ts: '5.9.3',
  }
  const key = (over: Record<string, unknown> = {}) => computeKey({ ...base, ...over })

  it('is 64 hex and stable', () => {
    expect(key()).toMatch(/^[0-9a-f]{64}$/)
    expect(key()).toBe(key())
  })
  it('1. changes for each part', () => {
    const k = key()
    const variants: Record<string, unknown>[] = [
      { spec: 'b.mjs' },
      { inputs: [['b.sql', hex(2)], ['a.sql', hex(9)]] }, // one input byte
      { inputs: [['b.sql', hex(2)]] },
      { exportHash: 'd'.repeat(64) },
      { shared: [['s2.mjs', hex(4)], ['s1.mjs', hex(9)]] }, // a shared file
      { imageId: 'sha256:' + 'e'.repeat(64) },
      { node: { ...base.node, version: 'v24.0.1' } },
      { node: { ...base.node, platform: 'linux' } },
      { node: { ...base.node, arch: 'x64' } },
      { ts: '5.9.4' },
    ]
    for (const v of variants) expect(key(v), JSON.stringify(v)).not.toBe(k)
    expect(new Set(variants.map((v) => key(v))).size).toBe(variants.length)
  })
  it('shuffled inputs / shared give the same key', () => {
    expect(key({ inputs: [...base.inputs].reverse(), shared: [...base.shared].reverse() })).toBe(key())
  })
  it('CACHE_FORMAT is part of the key (bumping it invalidates everything)', () => {
    expect(CACHE_FORMAT).toBe(2)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('fingerprintFiles / tsVersion', () => {
  it('2. hashes each file, null when any is missing or outside the root', () => {
    writeFileSync(join(dir, 'x.txt'), 'x')
    writeFileSync(join(dir, 'y.txt'), 'y')
    const got = fingerprintFiles(dir, ['x.txt', 'y.txt'])
    expect(got).toEqual([
      ['x.txt', '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881'],
      ['y.txt', 'a1fce4363854ff888cff4b8e7875d600c2682390412a8cf79b37d0b11148b0fa'],
    ])
    expect(fingerprintFiles(dir, ['x.txt', 'nope.txt'])).toBeNull()
    expect(fingerprintFiles(dir, ['../escape.txt'])).toBeNull()
    expect(fingerprintFiles(dir, ['/etc/hosts'])).toBeNull()
  })
  it('tsVersion reads node_modules/typescript/package.json, null when absent or malformed', () => {
    expect(tsVersion(dir)).toBeNull()
    mkdirSync(join(dir, 'node_modules/typescript'), { recursive: true })
    writeFileSync(join(dir, 'node_modules/typescript/package.json'), '{nope')
    expect(tsVersion(dir)).toBeNull()
    writeFileSync(join(dir, 'node_modules/typescript/package.json'), '{"version":"5.9.3"}')
    expect(tsVersion(dir)).toBe('5.9.3')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('imageIdOf (injected docker, never real)', () => {
  const ID = 'sha256:' + 'f'.repeat(64)
  it('asks docker image inspect for the id, capped at 15 s', () => {
    const calls: unknown[][] = []
    const spawn = (...a: unknown[]) => { calls.push(a); return { status: 0, stdout: `${ID}\n`, error: undefined } }
    expect(imageIdOf('postgres:17-alpine', { spawn })).toBe(ID)
    expect(calls[0][0]).toBe('docker')
    expect(calls[0][1]).toEqual(['image', 'inspect', '--format', '{{.Id}}', 'postgres:17-alpine'])
    expect(calls[0][2]).toMatchObject({ timeout: 15_000, encoding: 'utf8' })
  })
  it('null on a docker failure, a spawn error, a timeout or odd output', () => {
    expect(imageIdOf('x', { spawn: () => ({ status: 1, stdout: '', stderr: 'No such image' }) })).toBeNull()
    expect(imageIdOf('x', { spawn: () => ({ status: null, stdout: '', error: new Error('ENOENT') }) })).toBeNull()
    expect(imageIdOf('x', { spawn: () => ({ status: null, signal: 'SIGTERM', stdout: '' }) })).toBeNull()
    expect(imageIdOf('x', { spawn: () => ({ status: 0, stdout: 'not-an-id' }) })).toBeNull()
    expect(imageIdOf('x', { spawn: () => ({ status: 0, stdout: `${ID}\n${ID}\n` }) })).toBeNull()
  })
  it('never lets an image name be read as an option', () => {
    let called = false
    expect(imageIdOf('--help', { spawn: () => { called = true; return { status: 0, stdout: ID } } })).toBeNull()
    expect(called).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('specKey', () => {
  let root: string
  beforeEach(() => {
    root = join(dir, 'root')
    mkdirSync(join(root, 'node_modules/typescript'), { recursive: true })
    writeFileSync(join(root, 'node_modules/typescript/package.json'), '{"version":"5.9.3"}')
    writeFileSync(join(root, 'in.sql'), 'select 1;')
    writeFileSync(join(root, 'shared.txt'), 's')
  })
  const ID = 'sha256:' + '1'.repeat(64)
  const okTrace = { ok: true as const, observed: ['in.sql'], exportHash: H, image: 'img:1' }
  const shared = () => fingerprintFiles(root, ['shared.txt'])

  it('3. trace not ok => no key, with the trace reason', () => {
    expect(specKey(SPEC, { root, trace: { ok: false, why: 'nondeterministic source: x' }, sharedPrints: shared(), imageIdOf: () => ID })).toEqual({ key: null, why: 'nondeterministic source: x' })
  })
  it('3. imageIdOf null (docker down) => no key, "image … not present" (Review Focus 4)', () => {
    expect(specKey(SPEC, { root, trace: okTrace, sharedPrints: shared(), imageIdOf: () => null })).toEqual({ key: null, why: 'image img:1 not present' })
  })
  it('missing shared prints, a missing input, or no typescript version => no key', () => {
    expect(specKey(SPEC, { root, trace: okTrace, sharedPrints: null, imageIdOf: () => ID })).toMatchObject({ key: null })
    expect(specKey(SPEC, { root, trace: { ...okTrace, observed: ['gone.sql'] }, sharedPrints: shared(), imageIdOf: () => ID })).toMatchObject({ key: null, why: expect.stringContaining('gone.sql') })
    rmSync(join(root, 'node_modules'), { recursive: true })
    expect(specKey(SPEC, { root, trace: okTrace, sharedPrints: shared(), imageIdOf: () => ID })).toMatchObject({ key: null, why: expect.stringContaining('typescript') })
  })
  it('a key moves with an input byte and with the image id; also returns what a pass records', () => {
    const a = specKey(SPEC, { root, trace: okTrace, sharedPrints: shared(), imageIdOf: () => ID })
    expect(a).toMatchObject({ key: expect.stringMatching(/^[0-9a-f]{64}$/), exportHash: H, image: 'img:1', imageId: ID, inputs: [['in.sql', expect.any(String)]], sharedDigest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    writeFileSync(join(root, 'in.sql'), 'select 2;')
    const b = specKey(SPEC, { root, trace: okTrace, sharedPrints: shared(), imageIdOf: () => ID })
    expect(b.key).not.toBe((a as { key: string }).key)
    const c = specKey(SPEC, { root, trace: okTrace, sharedPrints: shared(), imageIdOf: () => 'sha256:' + '2'.repeat(64) })
    expect(c.key).not.toBe(b.key)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('passCounts (the validity rule + read validation)', () => {
  let t = NOW
  const clock = () => t
  beforeEach(() => { t = NOW })
  type Over = Record<string, unknown>

  /** A genuine pass in the real ledger plus the pass-file body that describes it. */
  async function earn(over: Over = {}) {
    const attemptId = newAttemptId()
    const b = await beginAttempt({ spec: SPEC, attemptId, worktree: '/w' }, { env, now: clock })
    const e = await endAttempt({ spec: SPEC, attemptId, outcome: 'pass', execHash: H }, { env, now: clock })
    return {
      v: CACHE_FORMAT, key: KEY, spec: SPEC, attemptId, startSeq: b.startSeq, endSeq: e.endSeq, execHash: H, startedAt: iso(t), passedAt: iso(t),
      head: 'h', branch: 'br', worktree: '/w', image: 'postgres:17-alpine', node: { version: 'v24', platform: 'darwin', arch: 'arm64' }, inputs: [], exportHash: H, sharedDigest: 'd', secs: 1, ...over,
    }
  }
  const check = async (entry: unknown, over: { key?: string; spec?: string; ledger?: unknown; now?: number } = {}) =>
    passCounts(entry, { key: KEY, spec: SPEC, ledger: over.ledger ?? (await readLedger(SPEC, { env, now: clock })), now: over.now ?? t })

  it('4. a valid pass counts', async () => {
    expect(await check(await earn())).toEqual({ ok: true })
  })
  it('4. revokedSeq >= startSeq => miss; a failure that ended BEFORE the pass started does not block it', async () => {
    const p = await earn()
    const f = newAttemptId()
    await beginAttempt({ spec: SPEC, attemptId: f }, { env, now: clock })
    await endAttempt({ spec: SPEC, attemptId: f, outcome: 'fail' }, { env, now: clock })
    expect(await check(p)).toMatchObject({ ok: false, why: expect.stringContaining('revoked') })
    const later = await earn()
    expect(await check(later)).toEqual({ ok: true })
  })
  it('4. ANY running record blocks, even a live pid (pid reuse) => miss', async () => {
    const p = await earn()
    await beginAttempt({ spec: SPEC, attemptId: newAttemptId(), pid: process.pid }, { env, now: clock })
    const r = await readLedger(SPEC, { env, now: clock })
    expect(r.ok && r.running.length).toBe(1)
    expect(await check(p, { ledger: r })).toMatchObject({ ok: false, why: expect.stringContaining('running') })
  })
  it('4. an unreadable ledger => miss', async () => {
    expect(await check(await earn(), { ledger: { ok: false, why: 'cannot lock' } })).toMatchObject({ ok: false, why: expect.stringContaining('cannot lock') })
  })
  it('4. ledger record missing / outcome not pass / attemptId, startSeq or execHash mismatch => miss', async () => {
    const p = await earn()
    expect(await check({ ...p, attemptId: newAttemptId() })).toMatchObject({ ok: false })
    expect(await check({ ...p, startSeq: p.startSeq + 100 })).toMatchObject({ ok: false })
    expect(await check({ ...p, execHash: 'd'.repeat(64), exportHash: 'd'.repeat(64) })).toMatchObject({ ok: false })
    expect(await check({ ...p, endSeq: p.endSeq + 1 })).toMatchObject({ ok: false })
    // a record whose outcome is not pass (a failure's attempt id offered as a pass)
    const f = newAttemptId()
    const b = await beginAttempt({ spec: SPEC, attemptId: f }, { env, now: clock })
    await endAttempt({ spec: SPEC, attemptId: f, outcome: 'fail', execHash: H }, { env, now: clock })
    const later = await earn()
    expect(await check({ ...later, attemptId: f, startSeq: b.startSeq })).toMatchObject({ ok: false })
  })
  it('4. execHash must equal exportHash (published only when all three materialisations agree)', async () => {
    const p = await earn()
    expect(await check({ ...p, exportHash: 'd'.repeat(64) })).toMatchObject({ ok: false, why: expect.stringContaining('exportHash') })
  })
  it('4. passedAt: older than 7 days => miss; more than 5 min in the future => miss; unparsable => miss; edges count', async () => {
    const p = await earn()
    expect(await check({ ...p, passedAt: iso(NOW - PASS_TTL_MS) })).toEqual({ ok: true })
    expect(await check({ ...p, passedAt: iso(NOW - PASS_TTL_MS - 1000) })).toMatchObject({ ok: false, why: expect.stringContaining('expired') })
    expect(await check({ ...p, passedAt: iso(NOW + FUTURE_TOLERANCE_MS) })).toEqual({ ok: true })
    expect(await check({ ...p, passedAt: iso(NOW + FUTURE_TOLERANCE_MS + 1000) })).toMatchObject({ ok: false, why: expect.stringContaining('future') })
    expect(await check({ ...p, passedAt: 'yesterday-ish' })).toMatchObject({ ok: false })
    expect(await check({ ...p, passedAt: undefined })).toMatchObject({ ok: false })
  })
  it('4. key different from the file name, wrong spec, wrong v, not an object => miss', async () => {
    const p = await earn()
    expect(await check({ ...p, key: 'c'.repeat(64) })).toMatchObject({ ok: false, why: expect.stringContaining('key') })
    expect(await check({ ...p, spec: 'other.mjs' })).toMatchObject({ ok: false })
    expect(await check({ ...p, v: 1 })).toMatchObject({ ok: false, why: expect.stringContaining('format 1') }) // an old format-1 pass: a miss, never a crash
    expect(await check({ ...p, v: CACHE_FORMAT + 1 })).toMatchObject({ ok: false })
    expect(await check(null)).toMatchObject({ ok: false })
    expect(await check('x')).toMatchObject({ ok: false })
  })
  it('5. delayed publish racing a failure: BEGIN A; BEGIN B; END B fail; END A pass; publish A => miss', async () => {
    const a = newAttemptId()
    const b = newAttemptId()
    const ba = await beginAttempt({ spec: SPEC, attemptId: a }, { env, now: clock })
    await beginAttempt({ spec: SPEC, attemptId: b }, { env, now: clock })
    await endAttempt({ spec: SPEC, attemptId: b, outcome: 'fail' }, { env, now: clock })
    const ea = await endAttempt({ spec: SPEC, attemptId: a, outcome: 'pass', execHash: H }, { env, now: clock })
    const entry = { v: CACHE_FORMAT, key: KEY, spec: SPEC, attemptId: a, startSeq: ba.startSeq, endSeq: ea.endSeq, execHash: H, exportHash: H, passedAt: iso(t) }
    publishPass(entry, { env })
    expect(await check(readPass(KEY, { env }))).toMatchObject({ ok: false, why: expect.stringContaining('revoked') })
  })
  it('accepts a numeric `now` or a clock function', async () => {
    const p = await earn()
    const ledger = await readLedger(SPEC, { env, now: clock })
    expect(passCounts(p, { key: KEY, spec: SPEC, ledger, now: () => NOW })).toEqual({ ok: true })
    expect(passCounts(p, { key: KEY, spec: SPEC, ledger, now: NOW })).toEqual({ ok: true })
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('pass store', () => {
  it('publishPass writes passes/<key>.json atomically and readPass reads it back', () => {
    publishPass({ key: KEY, spec: SPEC, passedAt: iso(NOW) }, { env })
    expect(JSON.parse(readFileSync(passFile(KEY), 'utf8'))).toMatchObject({ key: KEY })
    expect(readPass(KEY, { env })).toMatchObject({ key: KEY, spec: SPEC })
    expect(readdirSync(join(dir, 'passes'))).toEqual([`${KEY}.json`]) // no tmp left behind
  })
  it('publishPass refuses in CI and refuses a key that is not 64 hex (no path games)', () => {
    expect(() => publishPass({ key: KEY }, { env: { ...env, CI: 'true' } as NodeJS.ProcessEnv })).toThrow(/CI/)
    expect(existsSync(join(dir, 'passes'))).toBe(false)
    expect(() => publishPass({ key: '../x' }, { env })).toThrow()
    expect(() => publishPass({ key: 'abc' }, { env })).toThrow()
  })
  it('readPass: missing => null; no I/O in CI', () => {
    expect(readPass(KEY, { env })).toBeNull()
    putPassFile(KEY, { key: KEY })
    expect(readPass(KEY, { env: { ...env, CI: '1' } as NodeJS.ProcessEnv })).toBeNull()
    expect(existsSync(passFile(KEY))).toBe(true)
  })
  it('6. malformed pass JSON => readPass null and the file is deleted', () => {
    putPassFile(KEY, '{not json')
    expect(readPass(KEY, { env })).toBeNull()
    expect(existsSync(passFile(KEY))).toBe(false)
    putPassFile(KEY, '[1,2]')
    expect(readPass(KEY, { env })).toBeNull()
    expect(existsSync(passFile(KEY))).toBe(false)
  })
  it('readPass ignores a key that is not 64 hex', () => {
    expect(readPass('../../x', { env })).toBeNull()
  })

  it('7. prunePasses keeps at most 2,000 (the 5 oldest by passedAt go), deletes expired and malformed ones', () => {
    for (let i = 0; i < MAX_PASSES + 5; i++) putPassFile(hex(i + 1), { key: hex(i + 1), passedAt: iso(NOW - 1000 - i * 1000) })
    putPassFile(hex(9000), { key: hex(9000), passedAt: iso(NOW - PASS_TTL_MS - 5000) })
    putPassFile(hex(9001), '{broken')
    putPassFile(hex(9002), { key: hex(9002), passedAt: 'garbage' })
    prunePasses({ env, now: () => NOW })
    const left = new Set(readdirSync(join(dir, 'passes')))
    expect(left.size).toBe(MAX_PASSES)
    // index i has age (i+1) s, so the 5 largest i are the oldest
    for (let i = MAX_PASSES; i < MAX_PASSES + 5; i++) expect(left.has(`${hex(i + 1)}.json`)).toBe(false)
    expect(left.has(`${hex(1)}.json`)).toBe(true)
    expect(left.has(`${hex(MAX_PASSES)}.json`)).toBe(true)
    for (const k of [9000, 9001, 9002]) expect(left.has(`${hex(k)}.json`)).toBe(false)
  })
  it('prunePasses on a missing directory, or in CI, does nothing', () => {
    expect(() => prunePasses({ env, now: () => NOW })).not.toThrow()
    putPassFile(hex(1), { key: hex(1), passedAt: iso(NOW - PASS_TTL_MS - 5000) })
    prunePasses({ env: { ...env, CI: '1' } as NodeJS.ProcessEnv, now: () => NOW })
    expect(existsSync(passFile(hex(1)))).toBe(true)
  })

  it('8. clearCache({ ledger: false }) empties passes/ only; { ledger: true } also empties ledger/', async () => {
    const id = newAttemptId()
    await beginAttempt({ spec: SPEC, attemptId: id }, { env, now: () => NOW })
    await endAttempt({ spec: SPEC, attemptId: id, outcome: 'pass', execHash: H }, { env, now: () => NOW })
    putPassFile(hex(1), { key: hex(1) })
    putPassFile(hex(2), { key: hex(2) })
    await clearCache({ env, ledger: false })
    expect(readdirSync(join(dir, 'passes'))).toEqual([])
    expect(readdirSync(join(dir, 'ledger', SPEC)).length).toBeGreaterThan(0)
    putPassFile(hex(3), { key: hex(3) })
    await clearCache({ env, ledger: true })
    expect(readdirSync(join(dir, 'passes'))).toEqual([])
    expect(readdirSync(join(dir, 'ledger'))).toEqual([])
  })
  it('8. clearCache on an empty cache dir is fine', async () => {
    await expect(clearCache({ env, ledger: true })).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
const solo = (rows: { name: string; solo: boolean }[], n: string) => rows.find((r) => r.name === n)?.solo
describe('makePlan', () => {
  let root: string
  const ID = 'sha256:' + '1'.repeat(64)
  const FROZEN = [{ spec: 'scripts/sql-arms/f.mjs', frozen: '2026-10-14', pr: '#1', inputs: ['scripts/sql-arms/f.mjs'] }]
  const traces: Record<string, unknown> = {}
  let calls: string[] = []

  const mkDeps = (over: Record<string, unknown> = {}) => ({
    listSpecs: () => ['a.mjs', 'b.mjs', 'f.mjs'],
    traceSpec: async (name: string) => { calls.push(`trace ${name}`); return traces[name] ?? { ok: true, observed: [`in-${name}.sql`], exportHash: H, image: 'img:1' } },
    imageIdOf: (image: string) => { calls.push(`image ${image}`); return ID },
    listChanged: () => [] as string[] | null,
    frozenProofs: FROZEN,
    frozenShared: ['shared.txt'],
    sharedInputs: ['shared.txt'],
    ...over,
  })
  const plan = (flags: { frozenSkip: boolean; read: boolean; publish: boolean }, deps = mkDeps(), envOver: Record<string, string> = {}) =>
    makePlan({ root, base: 'c'.repeat(40), flags, env: { ...env, ...envOver } as NodeJS.ProcessEnv, now: () => NOW, deps })

  /** Publish a genuine pass for `name`, keyed exactly as the planner will key it. */
  async function publishFor(name: string, deps = mkDeps()) {
    const trace = (await deps.traceSpec(name)) as Awaited<ReturnType<typeof traceSpec>>
    const sk = specKey(name, { root, trace, sharedPrints: fingerprintFiles(root, deps.sharedInputs), imageIdOf: deps.imageIdOf }) as { key: string }
    const attemptId = newAttemptId()
    const b = await beginAttempt({ spec: name, attemptId, worktree: '/w' }, { env, now: () => NOW })
    const e = await endAttempt({ spec: name, attemptId, outcome: 'pass', execHash: H }, { env, now: () => NOW })
    publishPass({ v: CACHE_FORMAT, key: sk.key, spec: name, attemptId, startSeq: b.startSeq, endSeq: e.endSeq, execHash: H, exportHash: H, startedAt: iso(NOW), passedAt: iso(NOW), head: 'abc1234', branch: 'feat/x' }, { env })
    return sk.key
  }

  beforeEach(() => {
    calls = []
    for (const k of Object.keys(traces)) delete traces[k]
    root = join(dir, 'root')
    mkdirSync(join(root, 'scripts/sql-arms'), { recursive: true })
    mkdirSync(join(root, 'node_modules/typescript'), { recursive: true })
    writeFileSync(join(root, 'node_modules/typescript/package.json'), '{"version":"5.9.3"}')
    writeFileSync(join(root, 'shared.txt'), 's')
    for (const n of ['a.mjs', 'b.mjs', 'f.mjs']) writeFileSync(join(root, `in-${n}.sql`), n) // the input each injected trace names
    writeFileSync(join(root, 'scripts/sql-arms/f.mjs'), 'x')
  })

  it('9. read + frozenSkip: cached [a], frozen [f], run [b]', async () => {
    const key = await publishFor('a.mjs')
    const p = await plan({ frozenSkip: true, read: true, publish: true })
    expect(p).toMatchObject({ v: 1, base: 'c'.repeat(40), flags: { frozenSkip: true, read: true, publish: true }, inventory: ['a.mjs', 'b.mjs', 'f.mjs'], frozen: ['f.mjs'] })
    expect(p.cached).toEqual([{ name: 'a.mjs', key, attemptId: expect.stringMatching(/^[0-9a-f]{32}$/), startSeq: 1, passedAt: iso(NOW), branch: 'feat/x', head: 'abc1234' }])
    expect(p.run).toEqual([{ name: 'b.mjs', key: expect.stringMatching(/^[0-9a-f]{64}$/), why: expect.any(String), solo: true }]) // the injected trace has no `solo` field: unknown runs alone
    expect(p.shared).toMatch(/^[0-9a-f]{64}$/)
    expect(validatePlan(p, { inventory: ['a.mjs', 'b.mjs', 'f.mjs'], flags: p.flags })).toEqual([])
    expect(calls).not.toContain('trace f.mjs') // a frozen spec is not traced
  })
  it('9. main / always (read:false, frozenSkip:false): nothing cached or frozen, everything runs WITH its key (so it can publish)', async () => {
    await publishFor('a.mjs')
    const p = await plan({ frozenSkip: false, read: false, publish: true })
    expect(p.cached).toEqual([])
    expect(p.frozen).toEqual([])
    expect(p.run.map((r: { name: string }) => r.name)).toEqual(['a.mjs', 'b.mjs', 'f.mjs'])
    for (const r of p.run) expect(r.key).toMatch(/^[0-9a-f]{64}$/)
    expect(validatePlan(p, { inventory: ['a.mjs', 'b.mjs', 'f.mjs'], flags: p.flags })).toEqual([])
  })
  it('9. SQLARMS_SKIP_FROZEN=off (read:true, frozenSkip:false): a frozen spec is never cache-read, a is cached', async () => {
    const ka = await publishFor('a.mjs')
    await publishFor('f.mjs')
    const p = await plan({ frozenSkip: false, read: true, publish: true })
    expect(p.cached.map((c: { name: string; key: string }) => [c.name, c.key])).toEqual([['a.mjs', ka]])
    expect(p.frozen).toEqual([])
    expect(p.run.map((r: { name: string }) => r.name)).toEqual(['b.mjs', 'f.mjs'])
    expect(p.run.find((r: { name: string }) => r.name === 'f.mjs')).toMatchObject({ key: expect.stringMatching(/^[0-9a-f]{64}$/), why: expect.stringContaining('frozen') })
  })
  it('9. stale frozen registry => PlanError', async () => {
    const stale = mkDeps({ frozenProofs: [{ ...FROZEN[0], inputs: [...FROZEN[0].inputs, 'gone.txt'] }] })
    await expect(plan({ frozenSkip: true, read: true, publish: true }, stale)).rejects.toBeInstanceOf(PlanError)
    await expect(plan({ frozenSkip: true, read: true, publish: true }, stale)).rejects.toThrow(/stale frozen registry/)
    // the registry is only consulted when frozen-skip is on
    await expect(plan({ frozenSkip: false, read: true, publish: true }, stale)).resolves.toBeDefined()
  })
  it('9. git cannot list changes => nothing is frozen-skipped', async () => {
    const p = await plan({ frozenSkip: true, read: true, publish: true }, mkDeps({ listChanged: () => null }))
    expect(p.frozen).toEqual([])
    expect(p.run.map((r: { name: string }) => r.name)).toContain('f.mjs')
  })
  it('a changed frozen input makes the frozen spec run', async () => {
    const p = await plan({ frozenSkip: true, read: true, publish: true }, mkDeps({ listChanged: () => ['scripts/sql-arms/f.mjs'] }))
    expect(p.frozen).toEqual([])
    expect(p.run.map((r: { name: string }) => r.name)).toContain('f.mjs')
  })
  it('an input byte changing between publish and plan => the pass is not cached', async () => {
    await publishFor('a.mjs')
    writeFileSync(join(root, 'in-a.mjs.sql'), 'changed')
    const p = await plan({ frozenSkip: true, read: true, publish: true })
    expect(p.cached).toEqual([])
    expect(p.run.map((r: { name: string }) => r.name)).toContain('a.mjs')
  })
  it('a revoking failure after the pass => run; an expired pass => run and deleted', async () => {
    const key = await publishFor('a.mjs')
    const f = newAttemptId()
    await beginAttempt({ spec: 'a.mjs', attemptId: f }, { env, now: () => NOW })
    await endAttempt({ spec: 'a.mjs', attemptId: f, outcome: 'fail' }, { env, now: () => NOW })
    const p = await plan({ frozenSkip: true, read: true, publish: true })
    expect(p.cached).toEqual([])
    expect(p.run.find((r: { name: string }) => r.name === 'a.mjs')).toMatchObject({ why: expect.stringContaining('revoked') })
    // expired
    rmSync(passFile(key))
    const entry = { v: CACHE_FORMAT, key, spec: 'a.mjs', attemptId: 'x', startSeq: 1, endSeq: 2, execHash: H, exportHash: H, passedAt: iso(NOW - PASS_TTL_MS - 60_000) }
    putPassFile(key, entry)
    await plan({ frozenSkip: true, read: true, publish: true })
    expect(existsSync(passFile(key))).toBe(false)
  })
  it('Review Focus 4: docker down (imageIdOf null) => every spec uncacheable, the plan still partitions', async () => {
    const p = await plan({ frozenSkip: true, read: true, publish: true }, mkDeps({ imageIdOf: () => null }))
    expect(p.cached).toEqual([])
    expect(p.run).toEqual([
      { name: 'a.mjs', key: null, why: 'image img:1 not present', solo: true },
      { name: 'b.mjs', key: null, why: 'image img:1 not present', solo: true },
    ])
    expect(validatePlan(p, { inventory: ['a.mjs', 'b.mjs', 'f.mjs'], flags: p.flags })).toEqual([])
  })
  it('an untraceable spec runs with key null and the trace reason', async () => {
    traces['b.mjs'] = { ok: false, why: 'nondeterministic source: x: Date' }
    const p = await plan({ frozenSkip: true, read: true, publish: true })
    expect(p.run.find((r: { name: string }) => r.name === 'b.mjs')).toEqual({ name: 'b.mjs', key: null, why: 'nondeterministic source: x: Date', solo: true })
  })
  it('solo: the trace boolean goes on the run row; unknown (no field, trace failed, uncacheable, shared input missing) is solo', async () => {
    const ok = { ok: true, observed: ['in-a.mjs.sql'], exportHash: H, image: 'img:1' }
    traces['a.mjs'] = { ...ok, solo: false }
    traces['b.mjs'] = { ...ok, observed: ['in-b.mjs.sql'], solo: true }
    traces['f.mjs'] = { ok: false, why: 'x' }
    const p = await plan({ frozenSkip: false, read: false, publish: true })
    const soloOf = (n: string) => p.run.find((r: { name: string }) => r.name === n)?.solo
    expect([soloOf('a.mjs'), soloOf('b.mjs'), soloOf('f.mjs')]).toEqual([false, true, true])
    traces['a.mjs'] = { ...ok, solo: 'no' } // not a boolean: unknown
    expect(solo((await plan({ frozenSkip: false, read: false, publish: true })).run, 'a.mjs')).toBe(true)
    expect(solo((await plan({ frozenSkip: false, read: false, publish: true }, mkDeps({ imageIdOf: () => null }))).run, 'a.mjs')).toBe(true) // uncacheable: key null => solo
    const noShared = await plan({ frozenSkip: false, read: true, publish: true }, mkDeps({ sharedInputs: ['shared.txt', 'scripts/lib/not-written-yet.mjs'] }))
    for (const r of noShared.run) expect(r.solo).toBe(true)
  })
  it('a missing shared input makes every spec uncacheable and names it', async () => {
    const p = await plan({ frozenSkip: false, read: true, publish: true }, mkDeps({ sharedInputs: ['shared.txt', 'scripts/lib/not-written-yet.mjs'] }))
    expect(p.cached).toEqual([])
    for (const r of p.run) expect(r).toMatchObject({ key: null, why: 'shared input missing: scripts/lib/not-written-yet.mjs' })
    expect(p.shared).toBe('')
  })
  it('traces with a concurrency of at most 4', async () => {
    let live = 0
    let peak = 0
    const names = Array.from({ length: 12 }, (_, i) => `s${String(i).padStart(2, '0')}.mjs`)
    const deps = mkDeps({
      listSpecs: () => names,
      frozenProofs: [],
      traceSpec: async (name: string) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 15)); live--; return { ok: false, why: name } },
    })
    const p = await plan({ frozenSkip: false, read: false, publish: false }, deps)
    expect(p.run).toHaveLength(12)
    expect(peak).toBe(4)
  })
  it('CI is set => PlanError("CI is set") before any I/O', async () => {
    const boom = () => { throw new Error('I/O attempted') }
    const deps = mkDeps({ listSpecs: boom, traceSpec: boom, imageIdOf: boom, listChanged: boom })
    const ci = { ...env, CI: 'true' } as NodeJS.ProcessEnv
    const missingRoot = join(dir, 'does-not-exist')
    await expect(makePlan({ root: missingRoot, base: 'c'.repeat(40), flags: { frozenSkip: true, read: true, publish: true }, env: ci, now: () => NOW, deps })).rejects.toThrow(new PlanError('CI is set'))
    expect(readdirSync(dir)).toEqual(['root']) // nothing created in the cache dir either
  })
  it('an empty or unlistable spec directory => PlanError', async () => {
    await expect(plan({ frozenSkip: false, read: false, publish: false }, mkDeps({ listSpecs: () => [] }))).rejects.toBeInstanceOf(PlanError)
    await expect(plan({ frozenSkip: false, read: false, publish: false }, mkDeps({ listSpecs: () => { throw new Error('EACCES') } }))).rejects.toBeInstanceOf(PlanError)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('validatePlan', () => {
  const INV = ['a.mjs', 'b.mjs', 'c.mjs']
  const flags = { frozenSkip: true, read: true, publish: true }
  const cached = (name: string) => ({ name, key: hex(1), attemptId: 'x', startSeq: 1, passedAt: iso(NOW), branch: 'b', head: 'h' })
  const good = () => ({ v: 1, base: 'c'.repeat(40), flags, inventory: INV, cached: [cached('a.mjs')], frozen: ['b.mjs'], run: [{ name: 'c.mjs', key: hex(2), why: 'no pass' }], shared: hex(3) })
  const problems = (p: unknown, over: { inventory?: string[]; flags?: typeof flags } = {}) => validatePlan(p, { inventory: over.inventory ?? INV, flags: over.flags ?? flags })

  it('a good plan has no problems', () => {
    expect(problems(good())).toEqual([])
    expect(problems({ ...good(), run: [{ name: 'c.mjs', key: null, why: 'uncacheable' }] })).toEqual([])
  })
  it('10. empty inventory', () => {
    expect(problems({ ...good(), inventory: [], cached: [], frozen: [], run: [] }, { inventory: [] }).join('\n')).toMatch(/inventory is empty/)
  })
  it('10. inventory differs from the directory listing (Review Focus 3): added and deleted specs are named', () => {
    const msg = problems(good(), { inventory: ['a.mjs', 'b.mjs', 'd.mjs'] }).join('\n')
    expect(msg).toMatch(/inventory changed/)
    expect(msg).toContain('+d.mjs')
    expect(msg).toContain('-c.mjs')
  })
  it('10. a name in two lists', () => {
    expect(problems({ ...good(), frozen: ['a.mjs', 'b.mjs'] }).join('\n')).toMatch(/a\.mjs.*more than one list/)
  })
  it('10. a listed spec in none', () => {
    expect(problems({ ...good(), run: [] }).join('\n')).toMatch(/c\.mjs.*in none of/)
  })
  it('10. a name that is not in the inventory', () => {
    expect(problems({ ...good(), run: [{ name: 'zzz.mjs', key: null, why: 'x' }] }).join('\n')).toMatch(/zzz\.mjs.*not in the inventory/)
  })
  it('10. cached non-empty with read:false; frozen non-empty with frozenSkip:false', () => {
    const f = { ...flags, read: false }
    expect(problems({ ...good(), flags: f }, { flags: f }).join('\n')).toMatch(/cached.*read/)
    const g = { ...flags, frozenSkip: false }
    expect(problems({ ...good(), flags: g }, { flags: g }).join('\n')).toMatch(/frozen.*frozen-skip/)
  })
  it('10. a non-64-hex key (cached or run)', () => {
    expect(problems({ ...good(), cached: [{ ...cached('a.mjs'), key: 'abc' }] }).join('\n')).toMatch(/a\.mjs.*key/)
    expect(problems({ ...good(), run: [{ name: 'c.mjs', key: 'XYZ', why: 'x' }] }).join('\n')).toMatch(/c\.mjs.*key/)
  })
  it('10. v is not 1; not an object; flags differ from the expected ones', () => {
    expect(problems({ ...good(), v: 2 }).join('\n')).toMatch(/version/)
    expect(problems(null).join('\n')).toMatch(/not an object/)
    expect(problems(good(), { flags: { ...flags, publish: false } }).join('\n')).toMatch(/flags/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('traceSpec (the real child)', () => {
  it('traces a fixture spec, names the reason for a nondeterministic one, and survives a crash or a timeout', async () => {
    const ok = await traceSpec('a.mjs', { root: join(FIXTURES, 'plain') })
    expect(ok).toMatchObject({ ok: true, observed: ['scripts/sql-arms/a.mjs', 'supabase/migrations/m.sql'], image: 'postgres:17-alpine', solo: false })
    expect(await traceSpec('a.mjs', { root: join(FIXTURES, 'race-arm') })).toMatchObject({ ok: true, solo: true }) // the validated boolean is kept
    expect(await traceSpec('a.mjs', { root: join(FIXTURES, 'date') })).toMatchObject({ ok: false, why: expect.stringContaining('Date') })
    expect(await traceSpec('a.mjs', { root: join(FIXTURES, 'missing-anchor') })).toMatchObject({ ok: false, why: expect.stringContaining('trace child failed') })
    expect(await traceSpec('a.mjs', { root: join(FIXTURES, 'plain'), timeoutMs: 1 })).toMatchObject({ ok: false, why: expect.stringContaining('timed out') })
  }, 60_000)

  // Node 24 can wedge inside process.exit() of the trace child AFTER it printed its answer (see runTraceChild), which used to turn a
  // 0.4 s trace into the 30 s cap. The stand-in prints a valid answer and then never exits: the answer must be taken at once, and the
  // child must not be left behind. A child that prints nothing is still a failure.
  it('takes the answer of a child that printed it and then never exits, and kills that child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sql-arms-trace-hang-'))
    try {
      const pidFile = join(dir, 'pid')
      const answer = JSON.stringify({ ok: true, observed: ['scripts/sql-arms/a.mjs'], exportHash: 'a'.repeat(64), image: 'postgres:17-alpine', solo: false })
      const hang = join(dir, 'hang.mjs')
      writeFileSync(hang, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid))\nprocess.stdout.write(${JSON.stringify(answer + '\n')})\nsetInterval(() => {}, 1000)\n`)
      const t0 = Date.now()
      const r = await traceSpec('a.mjs', { root: join(FIXTURES, 'plain'), child: hang, timeoutMs: 60_000 })
      expect(r).toMatchObject({ ok: true, exportHash: 'a'.repeat(64), solo: false })
      expect(Date.now() - t0).toBeLessThan(30_000) // the answer did not wait for the cap (60 s here)
      const pid = Number(readFileSync(pidFile, 'utf8'))
      let alive = true
      for (let i = 0; i < 100 && alive; i++) {
        try { process.kill(pid, 0); await new Promise((res) => setTimeout(res, 50)) } catch { alive = false }
      }
      expect(alive).toBe(false)
      const silent = join(dir, 'silent.mjs')
      writeFileSync(silent, 'setInterval(() => {}, 1000)\n')
      expect(await traceSpec('a.mjs', { root: join(FIXTURES, 'plain'), child: silent, timeoutMs: 500 })).toMatchObject({ ok: false, why: expect.stringContaining('timed out') })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------
// Real-spec parity (Codex amendment): for EVERY real spec, the trace child's exportHash equals executionHash(assembleArms(...))
// computed here from this process's own import — two independent materialisations of the same SQL. The specs the scan or the
// checker refuses are pinned below (reason included) so a change to that list is visible in review.
//
// Specs the tracer refuses, by name -> the reason it reports. A spec appearing here is NOT cached and runs on every warm
// verify, so each entry must be a genuine nondeterministic source.
// (a substring of the reason is pinned, so a reworded checker message does not break this).
// Currently empty: every real spec is cacheable.
const UNCACHEABLE: Record<string, string> = {}

describe('every real spec', () => {
  it('trace child exportHash == executionHash(assembleArms(...)) here; the uncacheable set is pinned', async () => {
    const names: string[] = listSpecs(REPO_ROOT)
    expect(names.length).toBeGreaterThan(40)
    const traced: Record<string, Awaited<ReturnType<typeof traceSpec>>> = {}
    let next = 0
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (;;) {
        const name = names[next++]
        if (name === undefined) return
        traced[name] = await traceSpec(name, { root: REPO_ROOT })
      }
    }))
    const uncacheable: Record<string, string> = {}
    for (const name of names) {
      const t = traced[name]
      if (!t.ok) { uncacheable[name] = t.why; continue }
      const spec = (await import(join(REPO_ROOT, 'scripts/sql-arms', name))).default
      const payload = spec.payload ?? payloadFrom({ ...spec.payloadFrom, file: join(REPO_ROOT, spec.payloadFrom.file) })
      const assembled = assembleArms(spec, payload)
      expect(t.exportHash, name).toBe(executionHash(assembled))
      expect(t.image, name).toBe(assembled.image)
      expect(t.observed, name).toContain(`scripts/sql-arms/${name}`)
      expect(typeof t.solo, name).toBe('boolean')
    }
    expect(Object.keys(uncacheable).sort(), JSON.stringify(uncacheable)).toEqual(Object.keys(UNCACHEABLE).sort()) // the message names WHY a spec was refused
    for (const [name, why] of Object.entries(uncacheable)) expect(why, name).toContain(UNCACHEABLE[name])

    // SOLO REGRESSION (cache follow-ups, Item 2): the real classifier over every real spec. Every race-arm spec is solo, so is the
    // dblink + elapsed-time spec, and the classifier is not vacuous (some specs still run in parallel).
    const solo = Object.entries(traced).filter(([, t]) => t.ok && t.solo).map(([n]) => n)
    const raced: string[] = []
    for (const name of names) {
      const spec = (await import(join(REPO_ROOT, 'scripts/sql-arms', name))).default
      if (spec.arms.some((a: { race?: unknown }) => a.race)) raced.push(name)
    }
    expect(raced.length).toBeGreaterThanOrEqual(15)
    for (const name of raced) expect(solo, name).toContain(name)
    expect(solo).toContain('20261009090300-pr1-restore.mjs')
    expect(solo.length).toBeLessThan(names.length)
    expect(names.length - solo.length).toBeGreaterThanOrEqual(10)
  }, 120_000)
})

describe('shared inputs', () => {
  it('every path the runner side observes outside scripts/sql-arms/ is in CACHE_SHARED_INPUTS', async () => {
    const r = await checkSqlArmsDeps({ root: REPO_ROOT, only: [], isCovered: () => true })
    const outside = r.observed.filter((p: string) => !p.startsWith('scripts/sql-arms/'))
    expect(outside.length).toBeGreaterThan(5) // not blind: the runner and its libs were walked
    expect(outside.filter((p: string) => !CACHE_SHARED_INPUTS.includes(p))).toEqual([])
  })
  it('CACHE_SHARED_INPUTS ⊆ SQL_ARMS_DEP_GLOBS, and includes FROZEN_SHARED_INPUTS minus the workflow, and the cache machinery', () => {
    expect(CACHE_SHARED_INPUTS.filter((p: string) => !needsSqlArms([p]))).toEqual([])
    // The workflow is never loaded by a local run: the one (exact) exclusion.
    expect([...CACHE_SHARED_EXCLUDED]).toEqual(['.github/workflows/migration-replay.yml'])
    for (const p of FROZEN_SHARED_INPUTS.filter((q: string) => !CACHE_SHARED_EXCLUDED.includes(q))) expect(CACHE_SHARED_INPUTS).toContain(p)
    for (const p of CACHE_SHARED_EXCLUDED) expect(CACHE_SHARED_INPUTS).not.toContain(p)
    for (const p of [
      'scripts/lib/sql-arms-run-all.mjs',
      'scripts/lib/sql-arms-attempts.mjs',
      'scripts/lib/sql-arms-cache.mjs',
      'scripts/lib/sql-arms-trace-child.mjs',
      'scripts/lib/sql-arms-completeness.mjs',
      'scripts/lib/sql-arms-step.mjs',
      'scripts/lib/sql-arms-deps.mjs',
      'scripts/verify-sql-arms-cached.mjs',
    ]) expect(CACHE_SHARED_INPUTS).toContain(p)
    expect(new Set(CACHE_SHARED_INPUTS).size).toBe(CACHE_SHARED_INPUTS.length)
    expect(SQL_ARMS_DEP_GLOBS.length).toBeGreaterThan(0)
  })
})
