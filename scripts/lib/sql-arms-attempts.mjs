// What the SQL-arms runner executes, and (in later parts) the per-spec attempt ledger that records every local execution — a
// RUNNER LIB: scripts/verify-sql-arms.mjs imports it, so it may import node builtins, scripts/pipeline/lib/locks.mjs
// and scripts/lib/sql-arms-containers.mjs only, and every fs call site here is listed in KNOWN_RUNNER_FS (scripts/lib/sql-arms-completeness.mjs).
//
// WHY assembleArms. The local result cache (docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md §1) may reuse a
// pass only for the SQL that was really executed. So the runner executes FROM this pure assembly and records its hash, and
// the tracer (scripts/lib/sql-arms-trace-child.mjs) hashes the same assembly of its own, independent import. Each arm field
// is read exactly once, so a getter or Proxy cannot hand the hash one string and the database another.

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquire, machineId, release } from '../pipeline/lib/locks.mjs'
import { isProcessRunning } from './sql-arms-containers.mjs'

const DEFAULT_IMAGE = 'postgres:17-alpine'
const DEFAULT_ROLES = ['anon', 'authenticated', 'service_role']

/** Read a payload out of a real migration file, between two anchor lines. */
export function payloadFrom({ file, from, to }) {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  if (a === -1) throw new Error(`payloadFrom: start anchor not found: ${from}`)
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (b === -1) throw new Error(`payloadFrom: end anchor not found: ${to}`)
  return lines.slice(a, b + 1).join('\n')
}

// The fields judgeArm (scripts/lib/sql-arms-sentinel.mjs) reads from an arm, besides `race` (kept as the kind). "undefined"
// means absent, so an absent field never enters the hash as a key.
const judgeFields = (arm) => {
  const out = { name: arm.name }
  for (const k of ['expect', 'expectError', 'alsoExpect']) {
    const v = arm[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * The statements every arm runs, in the runner's order: fixture → setup → payload → inject → check (one session), or for a
 * race arm fixture → setup → payload → inject (pre), the two racing sessions, then check.
 *
 * TEMPLATE (optional `spec.template`, a non-empty string). The runner builds `fixture → template` ONCE into a template
 * database and every arm starts from a copy of it (CREATE DATABASE … TEMPLATE), so its own session runs only
 * setup → payload → inject → check. The assembly then carries `template` (fixture + template, the bytes the build runs) and
 * each arm `fromTemplate`; an arm with `fromTemplate: false` builds its world from the fixture as before (one that must NOT
 * start from the template state). Only database contents survive the copy, not session state (GUCs, SET ROLE, temp
 * tables), so a template must not leave anything the arms read in the session. A spec without `template` assembles to
 * exactly the bytes it did before the field existed (no new keys), so its cached passes stay valid.
 * @param {any} spec  the spec module's default export
 * @param {string} basePayload  spec.payload ?? payloadFrom(spec.payloadFrom)
 */
export function assembleArms(spec, basePayload) {
  const fixture = spec.fixture
  const template = spec.template
  if (template !== undefined && (typeof template !== 'string' || template.trim() === '')) {
    throw new TypeError('spec.template must be a non-empty SQL string (or absent)')
  }
  const baseCheck = spec.check ?? ''
  const image = spec.image ?? DEFAULT_IMAGE
  const roles = [...(spec.roles ?? DEFAULT_ROLES)]
  const arms = []
  for (const arm of spec.arms) {
    const setup = arm.setup ?? ''
    const payload = arm.payload ?? basePayload
    const inject = arm.inject ?? ''
    const check = arm.check ?? baseCheck
    const race = arm.race
    const flag = arm.fromTemplate
    const base = judgeFields(arm)
    if (flag !== undefined && typeof flag !== 'boolean') throw new TypeError(`arm "${base.name}": fromTemplate must be true or false`)
    if (flag !== undefined && template === undefined) throw new TypeError(`arm "${base.name}": fromTemplate needs spec.template`)
    const fromTemplate = template !== undefined && flag !== false
    const world = fromTemplate ? [] : [fixture]
    const tpl = template === undefined ? {} : { fromTemplate }
    if (race) {
      arms.push({ ...base, ...tpl, kind: 'race', race: { s1: race.s1, s2: race.s2 }, pre: [...world, setup, payload, inject].join('\n'), check })
    } else {
      arms.push({ ...base, ...tpl, kind: 'single', sql: [...world, setup, payload, inject, check].join('\n') })
    }
  }
  return template === undefined ? { image, roles, arms } : { image, roles, template: [fixture, template].join('\n'), arms }
}

/** JSON with object keys sorted at every level (arrays keep their order). */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** sha256 (hex) of the canonical JSON of an assembly. */
export function executionHash(assembled) {
  return createHash('sha256').update(canonicalJson(assembled)).digest('hex')
}

// THE ATTEMPT LEDGER (spec §2). Every LOCAL execution of a spec records BEGIN before any docker work and END after, under a
// per-spec lock, taking a sequence number each time. `revokedSeq` is the high-water mark of every non-pass END (fail,
// interrupted) and every abandon conversion: a cached pass counts only if it STARTED after it (pass.startSeq > revokedSeq)
// and no record of the spec is still `running`. Sequence numbers, never clocks, order events, so a clock moving backwards,
// a late publish or two failures recorded in either order cannot resurrect a pass.
//
// RECORDS ARE THE SOURCE OF TRUTH; state.json is a cache of them. Every transition writes the record first and state.json
// second, and every locked operation starts by reconciling state.json upwards from the records (seq = the largest number
// found anywhere, revokedSeq = the largest endSeq of any fail/interrupted/abandoned record). A process killed between the
// two writes therefore loses nothing: the next operation repairs the state, a revocation is never forgotten and a sequence
// number is never handed out twice. FAIL CLOSED: a BEGIN that cannot be persisted is a LedgerError and the runner refuses to
// run; lost or corrupt state is rebuilt with everything revoked. In CI (`CI` set and non-empty) there is no ledger at all and
// not a single file (or machine-id) is touched.
//
// Every fs call below is the ledger's own bookkeeping under the cache dir, never a file an arm reads (KNOWN_RUNNER_FS).

export const LEDGER_FORMAT = 1
export const ABANDON_AFTER_MS = 3 * 60 * 60e3
export const LEDGER_KEEP_MS = 30 * 24 * 60 * 60e3
const SPEC_NAME = /^[0-9A-Za-z][0-9A-Za-z._-]*\.mjs$/
const ATTEMPT_ID = /^[0-9a-f]{32}$/
const TERMINAL_REVOKING = ['fail', 'interrupted', 'abandoned']

export class LedgerError extends Error {}

/** @param {Record<string, string | undefined>} [env] */
export function cacheDir(env = process.env) {
  return env.SQLARMS_CACHE_DIR || path.join(os.homedir(), '.claude', 'pipeline-state', 'sql-arms-cache')
}
export const ledgerLockName = (spec) => `sql-arms-ledger-${spec}`
export const newAttemptId = () => randomBytes(16).toString('hex')
const inCi = (env) => env.CI !== undefined && env.CI !== ''
const specDir = (env, spec) => path.join(cacheDir(env), 'ledger', spec)
const iso = (ms) => new Date(ms).toISOString()

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')) }
function fileExists(file) { return fs.existsSync(file) }
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }) }
function removeFile(file) { fs.rmSync(file) }
function moveFile(from, to) { fs.renameSync(from, to) }
/** Names in a directory; a directory that does not exist yet is simply empty. */
function listDir(dir) {
  try { return fs.readdirSync(dir) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
}
/** The record files of a spec (not state.json, not the quarantine folder). */
const recordFiles = (dir) => listDir(dir).filter((f) => f.endsWith('.json') && f !== 'state.json')

/** Run fn while holding the spec's ledger lock. Any failure to lock or write is a LedgerError. */
async function withSpecLock(spec, { env, waitMs }, fn) {
  if (!SPEC_NAME.test(spec)) throw new LedgerError(`not a spec file name: ${spec}`)
  let lock
  try {
    ensureDir(path.join(cacheDir(env), 'locks'))
    lock = await acquire(ledgerLockName(spec), { waitMs, pollMs: 25, dir: path.join(cacheDir(env), 'locks') })
  } catch (e) {
    throw new LedgerError(`cannot lock the attempt ledger for ${spec} in ${cacheDir(env)}: ${e.message}`)
  }
  try {
    return await fn()
  } catch (e) {
    throw e instanceof LedgerError ? e : new LedgerError(`attempt ledger for ${spec}: ${e.message}`)
  } finally {
    release(lock)
  }
}

/** What the records and published passes say: the largest sequence number anywhere, and the largest revoking endSeq. */
function scanHistory(env, spec) {
  let maxSeq = 0
  let maxRevoked = 0
  const take = (v) => (Number.isSafeInteger(v) && v > maxSeq ? v : null)
  const dir = specDir(env, spec)
  for (const f of recordFiles(dir)) {
    let r
    try { r = readJson(path.join(dir, f)) } catch { continue } // malformed: readLedger quarantines it
    if (!r || typeof r !== 'object') continue
    maxSeq = take(r.startSeq) ?? maxSeq
    maxSeq = take(r.endSeq) ?? maxSeq
    if (TERMINAL_REVOKING.includes(r.outcome) && Number.isSafeInteger(r.endSeq) && r.endSeq > maxRevoked) maxRevoked = r.endSeq
  }
  const passes = path.join(cacheDir(env), 'passes')
  for (const f of listDir(passes)) {
    if (!f.endsWith('.json')) continue
    try {
      const p = readJson(path.join(passes, f))
      if (p && p.spec === spec) { maxSeq = take(p.startSeq) ?? maxSeq; maxSeq = take(p.endSeq) ?? maxSeq }
    } catch { /* an unreadable pass proves nothing */ }
  }
  return { maxSeq, maxRevoked }
}

/**
 * The spec's state, reconciled upwards from the records. Caller holds the lock and saves the result after its own writes.
 * Missing or corrupt state.json with any history on record: everything on record is revoked (one re-run each) and the counter
 * continues above every number already handed out, so a new failure can never sort below an old pass.
 */
function loadState(env, spec) {
  let state = null
  try {
    const s = readJson(path.join(specDir(env, spec), 'state.json'))
    if (s && s.v === LEDGER_FORMAT && Number.isSafeInteger(s.seq) && Number.isSafeInteger(s.revokedSeq) && s.revokedSeq <= s.seq && s.seq >= 0) state = s
  } catch { /* missing or corrupt */ }
  const { maxSeq, maxRevoked } = scanHistory(env, spec)
  if (!state) return { v: LEDGER_FORMAT, seq: maxSeq, revokedSeq: maxSeq }
  return { v: LEDGER_FORMAT, seq: Math.max(state.seq, maxSeq), revokedSeq: Math.max(state.revokedSeq, maxRevoked) }
}
function saveState(env, spec, s) {
  ensureDir(specDir(env, spec))
  writeAtomic(path.join(specDir(env, spec), 'state.json'), JSON.stringify(s))
}

function beginLocked({ env, spec, attemptId, worktree, pid, now }) {
  const file = path.join(specDir(env, spec), `${attemptId}.json`)
  if (fileExists(file)) throw new LedgerError(`attempt id already used: ${attemptId}`)
  const s = loadState(env, spec)
  s.seq += 1
  const rec = { v: LEDGER_FORMAT, attemptId, spec, startSeq: s.seq, endSeq: null, outcome: 'running', execHash: null, pid, machineId: machineId({ env }), startedAt: iso(now()), endedAt: null, worktree }
  ensureDir(specDir(env, spec))
  writeAtomic(file, JSON.stringify(rec)) // record first, state second
  saveState(env, spec, s)
  return { attemptId, startSeq: rec.startSeq }
}

export async function beginAttempt({ spec, attemptId = newAttemptId(), worktree = process.cwd(), pid = process.pid }, { env = process.env, now = Date.now, waitMs = 30_000 } = {}) {
  if (inCi(env)) return { attemptId, startSeq: null }
  if (!ATTEMPT_ID.test(attemptId)) throw new LedgerError(`bad attempt id: ${attemptId}`)
  return withSpecLock(spec, { env, waitMs }, () => beginLocked({ env, spec, attemptId, worktree, pid, now }))
}

function endLocked({ env, spec, attemptId, outcome, execHash, now }) {
  const file = path.join(specDir(env, spec), `${attemptId}.json`)
  const rec = readJson(file)
  if (!isRecord(rec, spec, attemptId)) throw new LedgerError(`attempt ${attemptId} has no valid BEGIN record`)
  if (rec.outcome !== 'running') throw new LedgerError(`attempt ${attemptId} already ended (${rec.outcome})`)
  const s = loadState(env, spec)
  s.seq += 1
  Object.assign(rec, { endSeq: s.seq, outcome, execHash, endedAt: iso(now()) })
  if (outcome !== 'pass') s.revokedSeq = Math.max(s.revokedSeq, s.seq)
  writeAtomic(file, JSON.stringify(rec)) // record first, state second
  saveState(env, spec, s)
  return { endSeq: rec.endSeq }
}

export async function endAttempt({ spec, attemptId, outcome, execHash = /** @type {string | null} */ (null) }, { env = process.env, now = Date.now, waitMs = 30_000 } = {}) {
  if (inCi(env)) return { endSeq: null }
  if (!['pass', 'fail', 'interrupted'].includes(outcome)) throw new LedgerError(`bad outcome: ${outcome}`)
  if (!ATTEMPT_ID.test(attemptId)) throw new LedgerError(`bad attempt id: ${attemptId}`)
  return withSpecLock(spec, { env, waitMs }, () => endLocked({ env, spec, attemptId, outcome, execHash, now }))
}

// A running record has no endSeq yet; every terminal one has an integer endSeq at or above its startSeq. Anything else is
// malformed (quarantined, counted as a failure), so a `fail` with a null endSeq can never slip past the revocation scan.
const isRecord = (r, spec, id) =>
  Boolean(r) && r.v === LEDGER_FORMAT && r.spec === spec && r.attemptId === id && Number.isSafeInteger(r.startSeq) &&
  ['running', 'pass', 'fail', 'interrupted', 'abandoned'].includes(r.outcome) && typeof r.startedAt === 'string' &&
  (r.outcome === 'running' ? r.endSeq === null : Number.isSafeInteger(r.endSeq) && r.endSeq >= r.startSeq)

/**
 * A malformed record counts as a failure, in two phases so a crash between them keeps the revocation: (1) a synthetic
 * `abandoned` record takes the next sequence number, (2) the malformed file moves to quarantine/. A retry after a crash
 * between the phases writes a second synthetic record, which is harmless.
 */
function quarantine({ env, spec, dir, file, s, me, now }) {
  s.seq += 1
  const synthetic = { v: LEDGER_FORMAT, attemptId: newAttemptId(), spec, startSeq: s.seq, endSeq: s.seq, outcome: 'abandoned', execHash: null, pid: null, machineId: me, startedAt: iso(now()), endedAt: iso(now()), worktree: null, quarantined: file }
  writeAtomic(path.join(dir, `${synthetic.attemptId}.json`), JSON.stringify(synthetic))
  ensureDir(path.join(dir, 'quarantine'))
  moveFile(path.join(dir, file), path.join(dir, 'quarantine', file))
  s.revokedSeq = Math.max(s.revokedSeq, s.seq)
  return synthetic
}

function readLocked({ env, spec, now, isAlive }) {
  const dir = specDir(env, spec)
  const s = loadState(env, spec)
  const me = machineId({ env })
  const records = {}
  const running = []
  for (const f of recordFiles(dir)) {
    const id = f.slice(0, -'.json'.length)
    const file = path.join(dir, f)
    let r
    try { r = readJson(file) } catch { r = null }
    if (!isRecord(r, spec, id)) {
      const synthetic = quarantine({ env, spec, dir, file: f, s, me, now })
      records[synthetic.attemptId] = synthetic
      continue
    }
    if (r.outcome === 'running') {
      const age = now() - Date.parse(r.startedAt)
      // Our own machine: a dead pid is proof. Another machine's pid says nothing, and a live pid may be a reused one, so
      // age alone (3 h) ends those. An unparseable start time counts as old.
      const dead = me !== null && r.machineId === me && !isAlive(r.pid)
      if (dead || !(age < ABANDON_AFTER_MS)) {
        s.seq += 1
        Object.assign(r, { outcome: 'abandoned', endSeq: s.seq, endedAt: iso(now()) })
        writeAtomic(file, JSON.stringify(r)) // record before state; reconciliation covers a crash in between
        s.revokedSeq = Math.max(s.revokedSeq, s.seq)
      } else {
        running.push(id)
      }
    }
    records[id] = r
  }
  saveState(env, spec, s)
  return { ok: true, revokedSeq: s.revokedSeq, running, records }
}

export async function readLedger(spec, { env = process.env, now = Date.now, isAlive = isProcessRunning, waitMs = 30_000 } = {}) {
  if (inCi(env)) return { ok: false, why: 'CI is set: no local ledger' }
  try {
    return await withSpecLock(spec, { env, waitMs }, () => readLocked({ env, spec, now, isAlive }))
  } catch (e) {
    return { ok: false, why: e.message }
  }
}

function pruneLocked({ env, spec, now }) {
  const dir = specDir(env, spec)
  // The reconciled state is made durable BEFORE any record is deleted, so pruning can never lower revokedSeq or seq.
  saveState(env, spec, loadState(env, spec))
  for (const f of recordFiles(dir)) {
    try {
      const r = readJson(path.join(dir, f))
      const t = Date.parse(r.endedAt ?? '')
      if (r.outcome !== 'running' && Number.isFinite(t) && now() - t > LEDGER_KEEP_MS) removeFile(path.join(dir, f))
    } catch { /* left for readLedger */ }
  }
}

export async function pruneLedger(spec, { env = process.env, now = Date.now, waitMs = 30_000 } = {}) {
  if (inCi(env)) return
  await withSpecLock(spec, { env, waitMs }, () => pruneLocked({ env, spec, now }))
}
