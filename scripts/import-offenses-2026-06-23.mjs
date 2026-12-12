// One-time historical-offense import from the guards-profiling export.
//
// The export carries only a per-guard "Count of Offenses" + a comma-separated
// "List of Offenses" (offense NAMES only — no dates, detachments, served-dates).
// We load each named offense as an employee_offenses row (kind='offense',
// source tagged) so the future richer export can replace just these rows.
//
//   node scripts/import-offenses-2026-06-23.mjs <path.xls>            # DRY RUN (default)
//   node scripts/import-offenses-2026-06-23.mjs <path.xls> --apply    # write to DB
//
// --apply is idempotent: it deletes existing rows with this source tag first,
// then re-inserts, so it can be re-run safely.

import * as XLSX from 'xlsx'
import * as fs from 'fs'
import { createClient } from '@supabase/supabase-js'
XLSX.set_fs(fs)

const APPLY = process.argv.includes('--apply')
const XLS_PATH = process.argv.find((a) => a.endsWith('.xls')) || './_import_guards.xls'
const SOURCE_TAG = 'profiling_import_2026-06-23'

// --- env ---
const env = Object.fromEntries(
  fs
    .readFileSync('.env.local', 'utf8')
    .split('\n')
    .filter((l) => l.includes('='))
    .map((l) => {
      const i = l.indexOf('=')
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()]
    }),
)
const supa = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
})

// --- helpers ---
const normCode = (c) => (c == null ? '' : String(c).trim().toUpperCase())
// Strip punctuation/whitespace so '*7825' -> '7825' matches a clean DB code.
const cleanCode = (c) => normCode(c).replace(/[^A-Z0-9]/g, '')
// Placeholder "codes" the owner used when the real code was unknown — never a
// real identity. Matching on these wrongly collides unrelated people onto
// whatever employee happens to carry the literal code (e.g. guard_code='Unknown').
const JUNK_CODES = new Set(['', 'UNKNOWN', 'UN', 'NA', 'NONE', 'TBD', 'TBA', 'NIL', 'NULL'])
const isJunkCode = (cc) => cc.length < 2 || JUNK_CODES.has(cc)
const normName = (n) =>
  n == null
    ? ''
    : String(n)
        .toUpperCase()
        .replace(/[^A-Z0-9 ]/g, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .sort()
        .join(' ')

// --- read export ---
const wb = XLSX.readFile(XLS_PATH, { cellDates: true })
const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: null, raw: false })

// --- fetch employees, build match maps ---
let emps = []
for (let from = 0; ; from += 1000) {
  const { data, error } = await supa
    .from('employees')
    .select('id, guard_code, previous_guard_codes, full_name')
    .range(from, from + 999)
  if (error) {
    console.error('employees fetch error:', error.message)
    process.exit(1)
  }
  emps = emps.concat(data)
  if (data.length < 1000) break
}
const byCode = new Map()
const byPrev = new Map()
const byName = new Map()
for (const e of emps) {
  const ck = cleanCode(e.guard_code)
  if (ck) byCode.set(ck, e)
  for (const p of e.previous_guard_codes || []) {
    const k = cleanCode(p)
    if (k) {
      if (!byPrev.has(k)) byPrev.set(k, [])
      byPrev.get(k).push(e)
    }
  }
  const nk = normName(e.full_name)
  if (nk) {
    if (!byName.has(nk)) byName.set(nk, [])
    byName.get(nk).push(e)
  }
}

// Match precedence: current guard_code → previous_guard_codes → unambiguous name.
// (Reapplied-employee rule: guard_code first, name fallback; never touch guard_code.)
function matchEmployee(r) {
  const gc = cleanCode(r['Guard Code'])
  const pc = cleanCode(r['Previous Guard Code'])
  const nm = normName(r['Guard Name'])
  const gcJunk = isJunkCode(gc)
  if (!gcJunk && byCode.has(gc)) return { emp: byCode.get(gc), how: 'code' }
  if (!gcJunk && byPrev.has(gc)) return { emp: byPrev.get(gc)[0], how: 'prev' }
  if (!isJunkCode(pc) && byCode.has(pc)) return { emp: byCode.get(pc), how: 'prevcol' }
  if (nm && byName.has(nm)) {
    const arr = byName.get(nm)
    if (arr.length === 1) return { emp: arr[0], how: 'name' }
    return { emp: null, how: 'name-ambiguous' }
  }
  // A junk placeholder code with no usable name is unattributable.
  if (gcJunk && !nm) return { emp: null, how: 'junk-code' }
  return { emp: null, how: 'unmatched' }
}

// --- build plan ---
const plan = []
const rep = {
  offenseGuards: 0,
  matched: 0,
  skippedBlank: 0,
  skippedAmbiguous: 0,
  skippedJunkCode: 0,
  cleanGuards: 0,
  messyGuards: 0,
  rowsClean: 0,
  rowsMessy: 0,
  byHow: {},
  unmatchedSamples: [],
  messySamples: [],
  planSamples: [],
}

function planRow(employee_id, deviation, remarks) {
  return {
    employee_id,
    kind: 'offense',
    date_reported: null,
    deviation,
    detachment_id: null,
    detachment_name: null,
    date_served: null,
    is_past_employment: false,
    remarks,
    source: SOURCE_TAG,
  }
}

for (const r of rows) {
  const cnt = Number(r['Count of Offenses']) || 0
  if (cnt === 0) continue
  rep.offenseGuards++
  const m = matchEmployee(r)
  rep.byHow[m.how] = (rep.byHow[m.how] || 0) + 1
  if (!m.emp) {
    if (m.how === 'name-ambiguous') rep.skippedAmbiguous++
    else if (m.how === 'junk-code') rep.skippedJunkCode++
    else rep.skippedBlank++
    if (rep.unmatchedSamples.length < 15)
      rep.unmatchedSamples.push({
        name: r['Guard Name'],
        code: r['Guard Code'],
        prev: r['Previous Guard Code'],
        how: m.how,
        cnt,
      })
    continue
  }
  rep.matched++
  const raw = String(r['List of Offenses'] || '').trim()
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  if (parts.length === cnt) {
    rep.cleanGuards++
    rep.rowsClean += parts.length
    for (const p of parts) {
      plan.push(planRow(m.emp.id, p, null))
      if (rep.planSamples.length < 12)
        rep.planSamples.push({ guard: m.emp.full_name, deviation: p })
    }
  } else {
    // Commas live INSIDE an offense (embedded dates / narratives). The Count is
    // authoritative but the boundaries aren't recoverable — store the whole list
    // as one flagged row for HR to split manually via the profile UI.
    rep.messyGuards++
    rep.rowsMessy++
    plan.push(
      planRow(
        m.emp.id,
        raw,
        `⚠ Auto-imported from profiling export; original count ${cnt} — verify/split manually.`,
      ),
    )
    if (rep.messySamples.length < 10)
      rep.messySamples.push({ guard: m.emp.full_name, cnt, split: parts.length, raw })
  }
}

const totalRows = plan.length

// --- report ---
console.log('============ OFFENSE IMPORT', APPLY ? '(APPLY)' : '(DRY RUN)', '============')
console.log('source tag:           ', SOURCE_TAG)
console.log('export rows:          ', rows.length)
console.log('offense-bearing guards:', rep.offenseGuards)
console.log('  matched:            ', rep.matched)
console.log('  skipped (blank/unmatched):', rep.skippedBlank)
console.log('  skipped (junk placeholder code):', rep.skippedJunkCode)
console.log('  skipped (ambiguous name): ', rep.skippedAmbiguous)
console.log('match breakdown:      ', JSON.stringify(rep.byHow))
console.log('clean guards (split==count):', rep.cleanGuards, '->', rep.rowsClean, 'rows')
console.log('messy guards (split!=count):', rep.messyGuards, '->', rep.rowsMessy, 'rows (1 flagged each)')
console.log('TOTAL ROWS TO INSERT: ', totalRows)
console.log('\nSample planned rows:')
rep.planSamples.forEach((s) => console.log(`   ${s.guard}  ::  ${s.deviation}`))
console.log('\nUnmatched/skipped samples:')
rep.unmatchedSamples.forEach((s) => console.log('  ', JSON.stringify(s)))
console.log('\nMessy (flagged-for-manual-split) samples:')
rep.messySamples.forEach((s) =>
  console.log(`   ${s.guard} [count=${s.cnt}, naive-split=${s.split}] :: ${JSON.stringify(s.raw)}`),
)

// persist the plan for auditing
fs.writeFileSync(
  './_offense_import_plan.json',
  JSON.stringify({ source: SOURCE_TAG, generatedRows: totalRows, report: rep, rows: plan }, null, 2),
)
console.log('\nPlan written to ./_offense_import_plan.json')

if (!APPLY) {
  console.log('\nDRY RUN — no rows written. Re-run with --apply to insert.')
  process.exit(0)
}

// --- apply ---
console.log('\nAPPLYING…')
const { error: delErr, count: delCount } = await supa
  .from('employee_offenses')
  .delete({ count: 'exact' })
  .eq('source', SOURCE_TAG)
if (delErr) {
  console.error('delete-existing error:', delErr.message)
  process.exit(1)
}
console.log('deleted existing source-tagged rows:', delCount ?? 0)

let inserted = 0
const CHUNK = 500
for (let i = 0; i < plan.length; i += CHUNK) {
  const slice = plan.slice(i, i + CHUNK)
  const { error } = await supa.from('employee_offenses').insert(slice)
  if (error) {
    console.error(`insert error at chunk ${i / CHUNK}:`, error.message)
    process.exit(1)
  }
  inserted += slice.length
  process.stdout.write(`\rinserted ${inserted}/${plan.length}`)
}
console.log(`\nDONE. Inserted ${inserted} rows.`)

const { count: finalCount } = await supa
  .from('employee_offenses')
  .select('*', { count: 'exact', head: true })
  .eq('source', SOURCE_TAG)
console.log('verify: source-tagged rows now in DB:', finalCount)
