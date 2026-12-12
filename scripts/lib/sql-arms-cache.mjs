// The SQL-arms local result cache: key, pass store, validity and plan (docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md).
//
// WHY. A local full verify runs every SQL-arms spec (about 60, 10-30 minutes of throwaway Postgres containers) whenever one
// of the runner's inputs changed, even though most specs' inputs did not move. This lets the local verify re-run only the
// specs whose traced inputs changed, or that are not provably passed on this machine, and report `skipped` when none is left.
//
// WHAT COUNTS AS A PASS. A pass is keyed by the CONTENT of everything the spec's answer depends on: the files a fresh-process
// trace observed (scripts/lib/sql-arms-trace-child.mjs), the hash of the SQL the runner would execute, the runner and cache
// machinery themselves (CACHE_SHARED_INPUTS), the Docker image actually present, and the Node / typescript versions. It is
// served only while the per-spec attempt ledger (scripts/lib/sql-arms-attempts.mjs) agrees: nothing failed since it started and
// nothing is running (`passCounts`).
//
// FAIL CLOSED. Anything this cannot account for makes a spec UNCACHEABLE for the run (it runs; nothing is written): a trace
// problem or crash, an input that is missing or outside the repo, a missing shared input, a missing image (Docker down), an
// unknown typescript version, an unreadable ledger, a malformed or expired pass. The cost of a wrong "run" is minutes; the
// cost of a wrong "cached" is a green verify that proved nothing.
//
// LOCAL ONLY: CI never calls this. With `CI` set and non-empty `makePlan` throws before any I/O, `publishPass` throws, and
// reading or pruning touches nothing. Not a runner lib: it spawns the tracer (which imports `typescript`), so the runner
// never imports it.

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquire, release } from '../pipeline/lib/locks.mjs'
import { cacheDir, canonicalJson, ledgerLockName, readLedger } from './sql-arms-attempts.mjs'
import { FROZEN_PROOFS, FROZEN_SHARED_INPUTS, frozenSkipDecision, listChangedSince, registryProblems } from './sql-arms-frozen.mjs'

// 2: shared .mjs inputs are fingerprinted comment-stripped (cs1) and the workflow file is no longer a shared input
// (docs/superpowers/specs/2026-10-19-sql-arms-cache-followups-design.md, item 4). A format-1 pass fails the `v` check in
// passCounts (`pass entry has format 1, expected 2`) and keys no longer match anyway: it is a miss and expires, never a crash.
export const CACHE_FORMAT = 2
export const PASS_TTL_MS = 7 * 24 * 60 * 60e3
export const MAX_PASSES = 2000
export const FUTURE_TOLERANCE_MS = 5 * 60e3
const TRACE_CAP_MS = 30_000
const TRACE_CONCURRENCY = 4
const IMAGE_CAP_MS = 15_000
const LOCK_WAIT_MS = 30_000
const STALE_TMP_MS = 60 * 60e3
// How long the trace child may take to EXIT after it has printed its answer before it is killed (see runTraceChild).
const TRACE_EXIT_GRACE_MS = 2_000
const TRACE_MAX_OUTPUT = 64 * 1024 * 1024

/**
 * Frozen shared inputs a LOCAL run never loads, so they are not cache shared inputs (still FROZEN_SHARED_INPUTS: the CI skip of a
 * frozen proof keeps them). Pinned exactly by a test.
 * @type {readonly string[]}
 */
export const CACHE_SHARED_EXCLUDED = Object.freeze(['.github/workflows/migration-replay.yml'])

/**
 * Files that change what EVERY spec means: the runner and its libs (the frozen-proof list already names them, run-all and
 * attempts included) plus the cache machinery itself, so a PR that changes the cache is never judged by its own (possibly
 * broken) cache.
 * @type {readonly string[]}
 */
export const CACHE_SHARED_INPUTS = Object.freeze([
  ...FROZEN_SHARED_INPUTS.filter((p) => !CACHE_SHARED_EXCLUDED.includes(p)),
  'scripts/lib/sql-arms-cache.mjs',
  'scripts/lib/sql-arms-trace-child.mjs',
  'scripts/lib/sql-arms-completeness.mjs',
  'scripts/lib/sql-arms-step.mjs',
  'scripts/lib/sql-arms-deps.mjs',
  'scripts/verify-sql-arms-cached.mjs',
])

/**
 * @typedef {string[]} Print  a [repo-relative path, sha256 of its bytes] pair
 * @typedef {{ frozenSkip: boolean, read: boolean, publish: boolean }} PlanFlags
 * @typedef {{ name: string, key: string, attemptId: string, startSeq: number, passedAt: string, branch: string, head: string }} CachedRow
 * @typedef {{ name: string, key: string | null, why: string, solo: boolean }} RunRow
 * @typedef {{ v: 1, base: string, flags: PlanFlags, inventory: string[], cached: CachedRow[], frozen: string[], run: RunRow[], shared: string }} Plan
 * @typedef {{ ok: true, observed: string[], exportHash: string, image: string, solo?: boolean } | { ok: false, why: string }} Trace
 * @typedef {Record<string, string | undefined>} Env
 * @typedef {number | (() => number) | undefined} Clock  a time in ms, or a function giving it (the ledger's convention)
 */

export class PlanError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PlanError'
  }
}

const TRACE_CHILD = fileURLToPath(new URL('./sql-arms-trace-child.mjs', import.meta.url))
const HEX64 = /^[0-9a-f]{64}$/
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/
const inCi = (env) => env.CI !== undefined && env.CI !== ''
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const nowMs = (now) => (typeof now === 'function' ? now() : now ?? Date.now())
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1)
const byPath = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)

// --- the key -------------------------------------------------------------------------------------------------------------

/**
 * sha256 of the canonical JSON of everything a spec's answer depends on. `inputs` and `shared` are [path, sha256] pairs,
 * sorted here so their order never matters.
 * @param {{ spec: string, inputs: readonly Print[], exportHash: string, shared: readonly Print[], imageId: string, node: { version: string, platform: string, arch: string }, ts: string }} parts
 * @returns {string} 64 hex
 */
export function computeKey({ spec, inputs, exportHash, shared, imageId, node, ts }) {
  return sha256(canonicalJson({ v: CACHE_FORMAT, spec, inputs: [...inputs].sort(byPath), export: exportHash, shared: [...shared].sort(byPath), image: imageId, node, ts }))
}

const requireTs = createRequire(import.meta.url)
let tsModule
/** The typescript module, or null when it cannot be loaded (then every file falls back to raw bytes). Loaded lazily, once. */
function loadTypescript() {
  if (tsModule === undefined) {
    try {
      tsModule = requireTs('typescript')
    } catch {
      tsModule = null
    }
  }
  return tsModule
}
// The directive pattern is searched over the WHOLE file text (a superset of "inside a comment"): a false positive only costs the
// raw fallback. Such a directive changes stack-frame file names, which the completeness checker consumes.
const SOURCE_DIRECTIVE = /[#@]\s*source(Mapping)?URL\s*=/
const LINE_TERMINATOR = /\r\n|[\r\n\u2028\u2029]/g

/**
 * Comment-stripped fingerprint of a JS module: `sha256('cs1\0' + stripped)`, where `stripped` is the source with every comment that
 * lies in the leading trivia of a TOP-LEVEL statement (or the end-of-file trivia) replaced by the line breaks it contained. Nothing
 * inside a statement is touched, so function/class source (`toString`), templates, regexes and line numbers are unchanged. A hashbang
 * line is kept byte-exact.
 * Returns null (caller uses the raw bytes) when it cannot be sure: typescript will not load, the text is not valid UTF-8, it has a
 * source-URL/mapping directive, it does not parse cleanly, or a stripped comment is followed by code on its last line.
 * @param {Uint8Array} bytes
 * @param {{ loadTs?: () => any, name?: string }} [o]
 * @returns {string | null} 64 hex
 */
export function commentStrippedPrint(bytes, { loadTs = loadTypescript, name = 'input.mjs' } = {}) {
  try {
    const ts = loadTs()
    if (!ts || typeof ts.createSourceFile !== 'function') return null
    const whole = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (SOURCE_DIRECTIVE.test(whole)) return null
    // A hashbang line stays byte-exact in the print (up to and including its first line break); the rest is parsed on its own so the
    // shebang trivia never takes part in comment-range positions.
    let head = ''
    let text = whole
    if (whole.startsWith('#!')) {
      const m = /\r\n|[\r\n\u2028\u2029]/.exec(whole)
      const cut = m ? m.index + m[0].length : whole.length
      head = whole.slice(0, cut)
      text = whole.slice(cut)
    }
    const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    if (!Array.isArray(sf.parseDiagnostics) || sf.parseDiagnostics.length > 0) return null
    const ranges = []
    for (const pos of [...sf.statements.map((st) => st.pos), sf.endOfFileToken.pos]) {
      for (const r of ts.getLeadingCommentRanges(text, pos) ?? []) ranges.push(r)
    }
    ranges.sort((a, b) => a.pos - b.pos)
    let out = ''
    let at = 0
    for (const r of ranges) {
      if (r.pos < at) return null // overlapping ranges: not understood
      const body = text.slice(r.pos, r.end)
      if (/[\u2028\u2029]/.test(body)) return null
      // Code after the comment on its last line would shift columns once the comment is gone.
      let i = r.end
      while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++
      if (i < text.length && text[i] !== '\n' && text[i] !== '\r') return null
      out += text.slice(at, r.pos) + '\n'.repeat((body.match(LINE_TERMINATOR) ?? []).length)
      at = r.end
    }
    return sha256('cs1\0' + head + out + text.slice(at))
  } catch {
    return null
  }
}

/**
 * [path, sha256(bytes)] for each repo-relative path, or null when any is missing, unreadable or outside `root`.
 * With `stripComments` a .mjs/.js file gets its comment-stripped print (commentStrippedPrint) instead, falling back to the raw
 * bytes when that returns null. Only SHARED inputs are fingerprinted that way: a spec's traced inputs are always raw bytes.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {{ stripComments?: boolean }} [o]
 * @returns {Print[] | null}
 */
export function fingerprintFiles(root, paths, { stripComments = false } = {}) {
  const out = []
  for (const p of paths) {
    if (typeof p !== 'string' || p === '' || path.isAbsolute(p) || p.split('/').includes('..')) return null
    try {
      const bytes = fs.readFileSync(path.join(root, p))
      const stripped = stripComments && /\.(mjs|js)$/.test(p) ? commentStrippedPrint(bytes, { name: baseName(p) }) : null
      out.push([p, stripped ?? sha256(bytes)])
    } catch {
      return null
    }
  }
  return out
}

/** Digest of a fingerprint list (the `sharedDigest` a pass records). @param {readonly Print[]} prints */
export const sharedDigest = (prints) => sha256(canonicalJson([...prints].sort(byPath)))

/** The `typescript` version the tracer's parser has (node_modules/typescript/package.json), or null. @param {string} root @returns {string | null} */
export function tsVersion(root) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', 'typescript', 'package.json'), 'utf8')).version
    return typeof v === 'string' && v !== '' ? v : null
  } catch {
    return null
  }
}

/**
 * The id of the image actually present for a (floating) tag, or null when docker cannot say (daemon down, image absent, odd
 * output). `spawn` is injectable so tests never run docker.
 * @param {string} image
 * @param {{ spawn?: (...args: any[]) => any }} [o]
 * @returns {string | null}
 */
export function imageIdOf(image, { spawn = spawnSync } = {}) {
  if (typeof image !== 'string' || image === '' || image.startsWith('-')) return null // a name is never an option
  const r = spawn('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { encoding: 'utf8', timeout: IMAGE_CAP_MS })
  if (!r || r.error || r.status !== 0) return null
  const id = String(r.stdout ?? '').trim()
  return IMAGE_ID.test(id) ? id : null
}

/**
 * Run the trace child and return its single answer line. The child prints ONE line and then calls `process.exit(0)`; the line is the
 * answer, the exit is housekeeping. On Node 24.14 that exit can wedge for good inside the platform shutdown (`node::NodePlatform::
 * Shutdown` -> `uv_thread_join` on a V8 worker that never wakes; seen by `sample` on a stuck child, mostly when several children
 * start at once): the answer is long since written but the process never ends, so waiting for its exit (execFile) turned a 0.4 s
 * trace into the 30 s cap and the spec into "trace timed out", i.e. uncacheable. So the answer is taken the moment its line is
 * complete, and a child that has not exited TRACE_EXIT_GRACE_MS later is killed. A crash prints no answer, so it is still a failure.
 * @param {string} child  the script to run (a test seam; production always passes TRACE_CHILD)
 * @returns {Promise<{ stdout: string } | { timedOut: true } | { failed: string }>}
 */
function runTraceChild(child, name, root, timeoutMs) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [child, name, root], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let graceTimer
    const finish = (r) => {
      if (settled) return
      settled = true
      clearTimeout(capTimer)
      clearTimeout(graceTimer)
      resolve(r)
    }
    const kill = () => { try { proc.kill('SIGKILL') } catch { /* already gone */ } }
    const capTimer = setTimeout(() => { kill(); finish({ timedOut: true }) }, timeoutMs)
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (d) => {
      stdout += d
      if (stdout.length > TRACE_MAX_OUTPUT) { kill(); finish({ failed: 'trace child printed too much' }); return }
      if (stdout.endsWith('\n') && graceTimer === undefined) graceTimer = setTimeout(() => { kill(); finish({ stdout }) }, TRACE_EXIT_GRACE_MS)
    })
    proc.stderr.on('data', (d) => { if (stderr.length < 64 * 1024) stderr += d })
    proc.on('error', (e) => finish({ failed: e.message }))
    proc.on('close', (code, signal) => {
      if (code === 0) return finish({ stdout })
      finish({ failed: stderr.trim().split('\n').find((l) => l.trim() !== '') ?? (code === null ? `signal ${signal}` : `exit ${code}`) })
    })
  })
}

/**
 * Trace one spec in a fresh process. Any crash, timeout or unparsable answer is `{ ok:false }`, never a throw.
 * @param {string} name
 * @param {{ root: string, timeoutMs?: number, child?: string }} o  `child`: a test seam, the script to run instead of the real tracer
 * @returns {Promise<Trace>}
 */
export async function traceSpec(name, { root, timeoutMs = TRACE_CAP_MS, child = TRACE_CHILD }) {
  const ran = await runTraceChild(child, name, root, timeoutMs)
  if ('timedOut' in ran) return { ok: false, why: `trace timed out after ${Math.round(timeoutMs / 1000)}s` }
  if ('failed' in ran) return { ok: false, why: `trace child failed: ${ran.failed}` }
  const { stdout } = ran
  let t
  try {
    t = JSON.parse(stdout)
  } catch {
    return { ok: false, why: 'trace child printed something that is not JSON' }
  }
  if (t && t.ok === false && typeof t.why === 'string') return { ok: false, why: t.why }
  if (t && t.ok === true && Array.isArray(t.observed) && t.observed.every((p) => typeof p === 'string') && HEX64.test(t.exportHash ?? '') && typeof t.image === 'string' && t.image !== '') {
    // `solo` is scheduling metadata: anything but a real boolean means "unknown", which runs alone
    return { ok: true, observed: t.observed, exportHash: t.exportHash, image: t.image, solo: typeof t.solo === 'boolean' ? t.solo : true }
  }
  return { ok: false, why: 'trace child answered with an unexpected shape' }
}

/**
 * The key for one traced spec, or why it has none. On success also returns what a pass records (`inputs`, `exportHash`,
 * `image`, `imageId`, `sharedDigest`).
 * @param {string} name
 * @param {{ root: string, trace: Trace, sharedPrints: readonly Print[] | null, imageIdOf: (image: string) => string | null, ts?: string | null }} o
 * @returns {{ key: null, why: string } | { key: string, inputs: Print[], exportHash: string, image: string, imageId: string, sharedDigest: string }}
 */
export function specKey(name, { root, trace, sharedPrints, imageIdOf: imageOf, ts }) {
  if (!trace.ok) return { key: null, why: trace.why }
  if (sharedPrints === null) return { key: null, why: 'a shared input is missing' }
  const inputs = fingerprintFiles(root, trace.observed)
  if (inputs === null) {
    const bad = trace.observed.find((p) => fingerprintFiles(root, [p]) === null)
    return { key: null, why: `an input of ${name} is missing or outside the repo: ${bad}` }
  }
  const imageId = imageOf(trace.image)
  if (imageId === null) return { key: null, why: `image ${trace.image} not present` }
  const version = ts === undefined ? tsVersion(root) : ts
  if (version === null) return { key: null, why: 'typescript version unknown (node_modules/typescript/package.json)' }
  const node = { version: process.version, platform: process.platform, arch: process.arch }
  const key = computeKey({ spec: name, inputs, exportHash: trace.exportHash, shared: sharedPrints, imageId, node, ts: version })
  return { key, inputs, exportHash: trace.exportHash, image: trace.image, imageId, sharedDigest: sharedDigest(sharedPrints) }
}

// --- the pass store ------------------------------------------------------------------------------------------------------

const passesDir = (env) => path.join(cacheDir(env), 'passes')
const passPath = (env, key) => path.join(passesDir(env), `${key}.json`)

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}

/** Atomic tmp + rename into passes/<key>.json. Throws in CI or when the key is not 64 hex (it names the file). @param {any} entry @param {{ env?: Env }} [o] */
export function publishPass(entry, { env = process.env } = {}) {
  if (inCi(env)) throw new Error('publishPass: CI is set — the local cache is never written in CI')
  if (typeof entry?.key !== 'string' || !HEX64.test(entry.key)) throw new Error('publishPass: the key must be 64 hex characters')
  fs.mkdirSync(passesDir(env), { recursive: true })
  writeAtomic(passPath(env, entry.key), JSON.stringify(entry))
}

/** Delete a pass file (an expired or malformed one). Never throws. @param {string} key @param {{ env?: Env }} [o] */
export function removePass(key, { env = process.env } = {}) {
  if (inCi(env) || !HEX64.test(key)) return
  try { fs.rmSync(passPath(env, key), { force: true }) } catch { /* left for the next prune */ }
}

/** The pass stored under `key`, or null. A file that is not a JSON object is deleted (self-healing). @param {string} key @param {{ env?: Env }} [o] @returns {any} */
export function readPass(key, { env = process.env } = {}) {
  if (inCi(env) || typeof key !== 'string' || !HEX64.test(key)) return null
  let text
  try {
    text = fs.readFileSync(passPath(env, key), 'utf8')
  } catch {
    return null
  }
  try {
    const entry = JSON.parse(text)
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) return entry
  } catch { /* malformed */ }
  removePass(key, { env })
  return null
}

/**
 * Spec §2 read validation + the validity rule, for a pass already looked up by `key`. `ledger` is `readLedger(spec)`'s answer
 * (abandoned and malformed records already converted). Pure.
 * `ignoreRunning`: do not refuse the pass because another attempt of the spec is still running. For a run that already holds the
 * pass (re-checks made while it holds its slot): an attempt that has not ended proves nothing against it, and one that ends in a
 * failure raises `revokedSeq`, which the very next line still enforces. The first look at a pass (the plan) never sets it.
 * @param {any} entry
 * @param {{ key: string, spec: string, ledger: any, now: Clock, ignoreRunning?: boolean }} o
 * @returns {{ ok: true } | { ok: false, why: string }}
 */
export function passCounts(entry, { key, spec, ledger, now, ignoreRunning = false }) {
  const miss = (why) => ({ ok: false, why })
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return miss('pass entry is not an object')
  if (entry.v !== CACHE_FORMAT) return miss(`pass entry has format ${JSON.stringify(entry.v)}, expected ${CACHE_FORMAT}`)
  if (entry.key !== key) return miss('pass entry key does not match its file name')
  if (entry.spec !== spec) return miss(`pass entry belongs to ${JSON.stringify(entry.spec)}, not ${spec}`)
  const passedAt = typeof entry.passedAt === 'string' ? Date.parse(entry.passedAt) : NaN
  if (!Number.isFinite(passedAt)) return miss('pass entry has no readable passedAt')
  const t = nowMs(now)
  if (t - passedAt > PASS_TTL_MS) return miss(`expired: passed ${entry.passedAt}, older than 7 days`)
  if (passedAt - t > FUTURE_TOLERANCE_MS) return miss(`passedAt ${entry.passedAt} is more than 5 minutes in the future`)
  if (!ledger || ledger.ok !== true) return miss(`attempt ledger unavailable: ${ledger?.why ?? 'no answer'}`)
  if (!ignoreRunning && ledger.running.length > 0) return miss(`an attempt of ${spec} is still running (${ledger.running.length})`)
  if (!Number.isSafeInteger(entry.startSeq) || entry.startSeq <= ledger.revokedSeq) {
    return miss(`revoked: the pass started at sequence ${entry.startSeq}, a failure ended at ${ledger.revokedSeq}`)
  }
  const rec = ledger.records?.[entry.attemptId]
  if (!rec) return miss(`no ledger record for attempt ${entry.attemptId}`)
  if (rec.outcome !== 'pass') return miss(`ledger record says ${rec.outcome}, not pass`)
  if (rec.startSeq !== entry.startSeq || rec.endSeq !== entry.endSeq) return miss('ledger record sequence numbers differ from the pass')
  if (typeof entry.execHash !== 'string' || rec.execHash !== entry.execHash) return miss('ledger execHash differs from the pass')
  if (entry.exportHash !== entry.execHash) return miss('pass exportHash differs from the runner execHash')
  return { ok: true }
}

const listPasses = (env) => {
  try { return fs.readdirSync(passesDir(env)) } catch { return [] }
}

/** Delete malformed, unreadable-date and expired passes, stale tmp files, then the oldest beyond MAX_PASSES. @param {{ env?: Env, now?: Clock }} [o] */
export function prunePasses({ env = process.env, now } = {}) {
  if (inCi(env)) return
  const t = nowMs(now)
  const live = []
  for (const f of listPasses(env)) {
    const file = path.join(passesDir(env), f)
    try {
      if (f.includes('.tmp-')) {
        if (t - fs.statSync(file).mtimeMs > STALE_TMP_MS) fs.rmSync(file, { force: true })
        continue
      }
      if (!f.endsWith('.json')) continue
      let at = NaN
      try {
        const entry = JSON.parse(fs.readFileSync(file, 'utf8'))
        at = entry !== null && typeof entry === 'object' && typeof entry.passedAt === 'string' ? Date.parse(entry.passedAt) : NaN
      } catch { /* malformed */ }
      if (!Number.isFinite(at) || t - at > PASS_TTL_MS) fs.rmSync(file, { force: true })
      else live.push({ file, at })
    } catch { /* a file that vanished or cannot be removed: the next prune retries */ }
  }
  live.sort((a, b) => a.at - b.at)
  for (const { file } of live.slice(0, Math.max(0, live.length - MAX_PASSES))) {
    try { fs.rmSync(file, { force: true }) } catch { /* retried next time */ }
  }
}

/** Empty passes/; with `ledger` also empty each spec's ledger directory, under that spec's ledger lock. @param {{ env?: Env, ledger?: boolean }} [o] */
export async function clearCache({ env = process.env, ledger = false } = {}) {
  if (inCi(env)) return
  for (const f of listPasses(env)) fs.rmSync(path.join(passesDir(env), f), { recursive: true, force: true })
  if (!ledger) return
  const root = path.join(cacheDir(env), 'ledger')
  let specs = []
  try { specs = fs.readdirSync(root) } catch { return }
  const lockDir = path.join(cacheDir(env), 'locks')
  fs.mkdirSync(lockDir, { recursive: true })
  for (const spec of specs) {
    const lock = await acquire(ledgerLockName(spec), { waitMs: LOCK_WAIT_MS, pollMs: 25, dir: lockDir })
    try {
      fs.rmSync(path.join(root, spec), { recursive: true, force: true })
    } finally {
      release(lock)
    }
  }
}

// --- the plan ------------------------------------------------------------------------------------------------------------

/** The spec file names the runner's `--all` would list, sorted. @param {string} root @returns {string[]} */
export function listSpecs(root) {
  return fs.readdirSync(path.join(root, 'scripts', 'sql-arms')).filter((f) => f.endsWith('.mjs')).sort()
}

async function pool(items, size, fn) {
  const out = new Map()
  let next = 0
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out.set(items[i], await fn(items[i]))
    }
  }))
  return out
}

/**
 * Decide, once, which specs may be served from cache or skipped as frozen and which must run.
 * @param {{ root: string, base: string, flags: PlanFlags, env?: Env, now?: Clock, deps?: Record<string, any>, ignoreRunning?: boolean }} o
 *   deps (tests): listSpecs, traceSpec, imageIdOf, listChanged, frozenProofs, frozenShared, sharedInputs
 *   ignoreRunning: see passCounts (only the wrapper's re-checks while it holds its slot)
 * @returns {Promise<Plan>}
 */
export async function makePlan({ root, base, flags, env = process.env, now, deps = {}, ignoreRunning = false }) {
  if (inCi(env)) throw new PlanError('CI is set')
  const d = {
    listSpecs,
    traceSpec,
    imageIdOf,
    listChanged: listChangedSince,
    frozenProofs: FROZEN_PROOFS,
    frozenShared: FROZEN_SHARED_INPUTS,
    sharedInputs: CACHE_SHARED_INPUTS,
    ...deps,
  }
  let inventory
  try {
    inventory = d.listSpecs(root)
  } catch (e) {
    throw new PlanError(`cannot list scripts/sql-arms: ${e.message}`)
  }
  if (inventory.length === 0) throw new PlanError('no specs found in scripts/sql-arms')

  // FROZEN (when allowed): exactly the runner's `--skip-frozen` rule. A stale registry is a plan error, as it is an exit 2 there.
  let frozen = []
  if (flags.frozenSkip) {
    const problems = registryProblems({ frozen: d.frozenProofs, shared: d.frozenShared, root })
    if (problems.length > 0) throw new PlanError(`stale frozen registry: ${problems.join('; ')}`)
    const changed = d.listChanged({ cwd: root, base })
    const decision = frozenSkipDecision({ frozen: d.frozenProofs, shared: d.frozenShared, changed })
    frozen = inventory.filter((n) => decision.skip.has(n))
  }
  const frozenSet = new Set(frozen)
  const frozenRegistered = new Set((d.frozenProofs ?? []).map((e) => baseName(String(e?.spec ?? ''))))
  const candidates = inventory.filter((n) => !frozenSet.has(n))

  // KEYS. A key is computed even when the cache is not read, so a run that is allowed to publish knows what to publish under.
  const sharedPrints = fingerprintFiles(root, d.sharedInputs, { stripComments: true })
  const missingShared = sharedPrints === null ? d.sharedInputs.find((p) => fingerprintFiles(root, [p]) === null) : null
  const ts = tsVersion(root)
  const images = new Map()
  const imageOf = (image) => {
    if (!images.has(image)) images.set(image, d.imageIdOf(image))
    return images.get(image)
  }
  const keys = new Map()
  let traces = null
  if (sharedPrints === null) {
    for (const n of candidates) keys.set(n, { key: null, why: `shared input missing: ${missingShared}` })
  } else {
    traces = await pool(candidates, TRACE_CONCURRENCY, async (n) => {
      try { return await d.traceSpec(n, { root }) } catch (e) { return { ok: false, why: `trace failed: ${e.message}` } }
    })
    for (const n of candidates) keys.set(n, specKey(n, { root, trace: traces.get(n), sharedPrints, imageIdOf: imageOf, ts }))
  }

  // LOOKUP.
  const cached = []
  const run = []
  for (const n of candidates) {
    const k = keys.get(n)
    // solo: true whenever unknown (no trace, trace failed, uncacheable, field missing) so a doubtful spec never shares the machine
    const solo = traces ? (traces.get(n)?.ok === true && traces.get(n)?.solo === false ? false : true) : true
    const runRow = (why) => run.push({ name: n, key: k.key, why, solo })
    if (k.key === null) { runRow(k.why); continue }
    if (!flags.read) { runRow('cache read not allowed'); continue }
    if (frozenRegistered.has(n) && !flags.frozenSkip) { runRow('frozen spec: the cache is not read while frozen-skip is off'); continue }
    const pass = readPass(k.key, { env })
    if (pass === null) { runRow('no cached pass'); continue }
    const ledger = await readLedger(n, { env, now: () => nowMs(now) })
    const c = passCounts(pass, { key: k.key, spec: n, ledger, now, ignoreRunning })
    if (!c.ok) {
      if (c.why.startsWith('expired')) removePass(k.key, { env })
      runRow(c.why)
      continue
    }
    cached.push({ name: n, key: k.key, attemptId: pass.attemptId, startSeq: pass.startSeq, passedAt: pass.passedAt, branch: pass.branch, head: pass.head })
  }
  return { v: 1, base, flags, inventory, cached, frozen, run, shared: sharedPrints === null ? '' : sharedDigest(sharedPrints) }
}

/**
 * Independent checks on a plan (the planner is not trusted by its consumers). Empty array = valid.
 * @param {unknown} plan
 * @param {{ inventory: string[], flags: PlanFlags }} expected  the spec directory listing and the permissions
 * @returns {string[]}
 */
export function validatePlan(plan, { inventory, flags }) {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) return ['plan is not an object']
  const problems = []
  if (plan.v !== 1) problems.push(`plan version ${JSON.stringify(plan.v)} is not 1`)
  const names = Array.isArray(plan.inventory) && plan.inventory.every((n) => typeof n === 'string') ? plan.inventory : null
  if (names === null) return [...problems, 'plan inventory is not a list of names']
  if (names.length === 0) problems.push('plan inventory is empty')
  const listed = [...inventory].sort()
  const planned = [...names].sort()
  const added = listed.filter((n) => !planned.includes(n))
  const removed = planned.filter((n) => !listed.includes(n))
  if (added.length > 0 || removed.length > 0) {
    problems.push(`inventory changed: ${[...added.map((n) => `+${n}`), ...removed.map((n) => `-${n}`)].join(' ')}`)
  }
  const f = plan.flags
  if (!f || f.frozenSkip !== flags.frozenSkip || f.read !== flags.read || f.publish !== flags.publish) problems.push('plan flags differ from the expected flags')

  const rows = (list) => (Array.isArray(list) ? list : null)
  const cachedRows = rows(plan.cached)
  const runRows = rows(plan.run)
  const frozenNames = rows(plan.frozen)
  if (cachedRows === null || runRows === null || frozenNames === null) return [...problems, 'plan cached / frozen / run are not lists']
  const where = new Map()
  const place = (name, list) => {
    if (typeof name !== 'string') { problems.push(`${list} holds something that is not a spec name`); return }
    if (where.has(name)) problems.push(`${name} is in more than one list (${where.get(name)}, ${list})`)
    else where.set(name, list)
    if (!names.includes(name)) problems.push(`${name} (${list}) is not in the inventory`)
  }
  for (const r of cachedRows) place(r?.name, 'cached')
  for (const n of frozenNames) place(n, 'frozen')
  for (const r of runRows) place(r?.name, 'run')
  for (const n of names) if (!where.has(n)) problems.push(`${n} is in none of cached / frozen / run`)
  if (cachedRows.length > 0 && !flags.read) problems.push('cached is non-empty but cache reads are not allowed (flags.read is false)')
  if (frozenNames.length > 0 && !flags.frozenSkip) problems.push('frozen is non-empty but frozen-skip is not allowed (flags.frozenSkip is false)')
  for (const r of cachedRows) if (typeof r?.key !== 'string' || !HEX64.test(r.key)) problems.push(`${r?.name}: cached key is not 64 hex`)
  for (const r of runRows) if (r?.key !== null && (typeof r?.key !== 'string' || !HEX64.test(r.key))) problems.push(`${r?.name}: run key is neither null nor 64 hex`)
  return problems
}
