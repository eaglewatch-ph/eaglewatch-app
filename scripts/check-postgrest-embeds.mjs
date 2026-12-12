#!/usr/bin/env node
// scripts/check-postgrest-embeds.mjs  —  `npm run verify:postgrest-embeds`
//
// Probes every literal PostgREST select in app/ and lib/ against a REPLAYED local stack, so an embed that resolves on
// prod but not on the schema the migrations build (#1553: `temp_out_guards … detachments(name)`, no foreign key in any
// migration) fails CI instead of logging PGRST200 forever. Plan: docs/superpowers/plans/2026-10-29-replay-parity-batch.md T2.
//
//   SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=… node scripts/check-postgrest-embeds.mjs
//   node scripts/check-postgrest-embeds.mjs --extract-only     list what would be probed; no network, no keys
//
// What counts (extraction, scripts/lib/postgrest-embeds.mjs): a `.from('<table>')…select(<arg>)` chain whose table and
// select are string literals (no-substitution templates, `'a' + 'b'` and a same-file `const NAME = '…'` included). A dynamic table or select is
// `unresolved`: counted and listed, never probed. `.rpc(` and `.schema(` chains and `v_…` views are skipped.
//
// Outcome policy: a probe `GET /rest/v1/<t>?select=<sel>&limit=0` passes ONLY on HTTP 2xx.
//   schema failure          PGRST200/201/100/205, 42703, 42P01   -> fails unless listed in docs/postgrest-embeds-baseline.json
//   infrastructure failure  401/403, 5xx, timeout, transport error, non-JSON body, unknown error code
//                           -> always fails; never baselinable (it says nothing about the schema)
// Also fails: zero successful probes, a stack that never answers a known-good probe, a stale baseline entry (it now
// passes, or its select is gone from the code), a baseline entry with no reason.
//
// The service-role key proves schema RESOLUTION, not row-level security; the app-role path is covered by the e2e specs.
// Local stacks only: a non-loopback URL is refused, so a prod key pasted into the environment cannot be sent anywhere.
//
// Exit 0 = clean, 1 = findings, 2 = the guard itself is broken or misconfigured.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { classifyProbe, collectProbes, extractSelects, formatCounts, judge, probeKey, probeOne, waitForReady } from './lib/postgrest-embeds.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const BASELINE_FILE = 'docs/postgrest-embeds-baseline.json'
const SEARCH_DIRS = ['app', 'lib']
const SOURCE_FILE = /\.[cm]?[jt]sx?$/
const TEST_FILE = /(^|\/)__tests__\/|\.(test|spec)\.[cm]?[jt]sx?$/
// Census floor on literal chains found (~80% of the count when this was written): a listing that went blind would
// otherwise probe nothing and look clean. Raise as the tree grows.
export const MIN_FOUND = 2400
const CONCURRENCY = 8
const READY_PROBE = { table: 'detachments', select: 'id' }

function listSourceFiles() {
  // Tracked AND untracked-but-not-ignored files (#1587): a new page probed by a local verify
  // before `git add` must not pass unprobed. A tracked file deleted on disk is skipped. `-z`
  // keeps paths raw: git would otherwise quote non-ASCII names, which then fail existsSync.
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', ...SEARCH_DIRS], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return [...new Set(out.split('\0'))].filter((f) => SOURCE_FILE.test(f) && !TEST_FILE.test(f) && existsSync(join(ROOT, f)))
}

function loadBaseline() {
  const doc = JSON.parse(readFileSync(join(ROOT, BASELINE_FILE), 'utf8'))
  if (!doc || !Array.isArray(doc.failures)) throw new Error(`${BASELINE_FILE}: expected { failures: [...] }`)
  return doc.failures
}

export function isLoopback(url) {
  try {
    const h = new URL(url).hostname
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1'
  } catch {
    return false
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

function printList(title, rows, fmt) {
  if (rows.length === 0) return
  console.log(`\n${title} (${rows.length}):`)
  for (const r of rows) console.log(`  ${fmt(r)}`)
}

async function main(argv) {
  const extractOnly = argv.includes('--extract-only')
  const files = listSourceFiles()
  const extractions = files.map((f) => extractSelects(readFileSync(join(ROOT, f), 'utf8'), f))
  const collected = collectProbes(extractions)
  console.log(`scanned ${files.length} files in ${SEARCH_DIRS.join(', ')}: ${collected.foundCount} literal selects, ${collected.probes.length} distinct probes, ${collected.views.length} on views (skipped), ${collected.skipped.length} rpc/schema chains (skipped), ${collected.unresolved.length} unresolved`)
  if (collected.foundCount < MIN_FOUND) {
    console.error(`FAIL (guard broken): only ${collected.foundCount} literal selects found, expected at least ${MIN_FOUND}; the file listing or the extractor went blind`)
    return 2
  }
  printList('unresolved (dynamic table or select; report-only)', collected.unresolved, (u) => `${u.file}:${u.line}  ${u.table ?? '?'}  ${u.reason}`)
  if (extractOnly) {
    for (const p of collected.probes) console.log(`${p.table}\t${p.select}\t${p.locations[0]}`)
    return 0
  }

  const base = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) {
    console.error('FAIL (guard misconfigured): set SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY for the replayed local stack')
    return 2
  }
  if (!isLoopback(base)) {
    console.error(`FAIL (guard misconfigured): ${base} is not a loopback address; this guard probes a local replayed stack only`)
    return 2
  }

  const ready = await waitForReady({ probe: () => probeOne({ base, key, ...READY_PROBE }) })
  if (!ready) {
    console.error(`FAIL (infrastructure): ${base} did not answer a known-good probe (detachments?select=id&limit=0) with 2xx after 10 tries`)
    return 1
  }

  const outcomes = new Map()
  await mapLimit(collected.probes, CONCURRENCY, async (p) => {
    outcomes.set(probeKey(p.table, p.select), classifyProbe(await probeOne({ base, key, table: p.table, select: p.select })))
  })

  const verdict = judge({ ...collected, outcomes, baseline: loadBaseline() })
  const where = (p) => p.locations.slice(0, 3).join(', ') + (p.locations.length > 3 ? `, +${p.locations.length - 3} more` : '')
  printList('baselined schema failures (pre-existing; docs/postgrest-embeds-baseline.json)', verdict.baselined, (p) => `${p.table}  select=${p.select}  [${p.code}]  ${where(p)}`)
  printList('NEW schema failures', verdict.newSchema, (p) => `${p.table}  select=${p.select}  [${p.code}] ${p.detail}\n      at ${where(p)}`)
  printList('INFRASTRUCTURE failures (never baselinable)', verdict.infra, (p) => `${p.table}  select=${p.select}  [${p.code}] ${p.detail}\n      at ${where(p)}`)
  printList('STALE baseline entries (remove them)', verdict.stale, (s) => `${s.table}  select=${s.select}  (${s.why})`)
  printList('BASELINE problems', verdict.problems, (m) => m)
  if (verdict.noSuccess) console.error('FAIL: zero successful probes')
  console.log(`\n${formatCounts(verdict.counts)}`)
  console.log(verdict.ok ? 'OK' : 'FAIL')
  return verdict.ok ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // exitCode, not process.exit(): the --extract-only listing is ~230 KB, and exit() drops
  // whatever stdout has not flushed to a pipe yet (CI truncated it, hiding the verdict line).
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code },
    (e) => {
      console.error(`FAIL (guard broken): ${e && e.stack ? e.stack : e}`)
      process.exitCode = 2
    },
  )
}
