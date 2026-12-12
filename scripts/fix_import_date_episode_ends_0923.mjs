// Correct employment-episode end dates that are really the 2026-05-27 import
// date, using the Glide sheet's real exit date (2026-09-23).
//
// WHY. 20260527174712_backfill_employment_episodes.sql closed every episode
// with COALESCE(end_date, CURRENT_DATE), so a guard with no exit date on file
// got the day the backfill ran. Measured 2026-09-23: 186 episodes end on
// 2026-05-27, crediting ~1,465 years of service that never happened — a 2015
// hire who left in 2016 counts as employed for a decade in Guard Experience
// (v_guard_experience_days) and in fit_guard_signals.
//
// WHAT IT DOES, per episode ending 2026-05-27 with an exit reason:
//   * the sheet has exactly ONE exit date for the guard (matched by guard_code,
//     or by exact name for a codeless guard with exactly one codeless record):
//       - on/after the episode's start  -> set end_date to it;
//       - before the start              -> SKIP: it belongs to an earlier stint
//                                           (episodes_dates_sane would refuse it
//                                           anyway), reported for a human;
//   * no exit date anywhere in the sheet   -> leave the date, but append a note
//     to `notes` saying it is the import date, not a real exit. Do NOT set it
//     NULL: both experience views count a NULL end as "today", which is worse.
//   * several different exit dates         -> SKIP, reported.
// The sheet's exit date is the column for the episode's own exit reason
// (Date Resigned for resigned, …); an exit reason whose column is empty falls
// back to the single non-empty exit date only when there is exactly one.
//
// The sheet is parsed by the reseed's own Python parser, once, into a JSON file
// this script reads — so the column mapping (including the shifted exit block)
// is exactly the one the reseed uses:
//     /usr/bin/python3 scripts/fix_import_date_episode_ends_0923.py --sheet PATH > /tmp/sheet-exits.json
//
// SAFETY: dry run by default; --confirm requires --snapshot=<file> (outside
// the repo) and writes every episode it will touch first. Each PATCH re-asserts
// end_date=eq.2026-05-27 in its filter, so an episode changed since the plan is
// left alone.
//
//     node scripts/fix_import_date_episode_ends_0923.mjs --sheet=/tmp/sheet-exits.json
//     node scripts/fix_import_date_episode_ends_0923.mjs --sheet=/tmp/sheet-exits.json --confirm --snapshot=/path/before.json
//     SHOW_NOTES=N … (dry run) also prints the first N placeholder episodes with their sheet rows
import { readFileSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
register('./alias-hook.mjs', import.meta.url)
const { IN_CHUNK_SIZE } = await import('@/lib/supabase/chunked-in')

// Default: the 2026-05-27 episode backfill. --end-dates=a,b,… widens it to the
// dates later reseed rounds were APPLIED: _episode_lifecycle_on_status_change
// closes a stint with COALESCE(employees.end_date, CURRENT_DATE), and the
// reseed sets employees.end_date from the sheet only when the sheet has a
// usable exit date — so a guard the sheet flips to terminal without one gets
// the run date. (In the app's own movement flow CURRENT_DATE is the effective
// date and correct, which is why the trigger is left as it is.)
const arg0 = (k) => process.argv.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const END_DATES = (arg0('end-dates') ?? '2026-05-27').split(',').map(s => s.trim()).filter(Boolean)
const noteFor = (d) => `end_date ${d} is the date a roster import ran, not a real exit date (no exit date in the Glide sheet as of 2026-09-18)`
const NOTE_MARKS = ['is the date a roster import ran, not a real exit date', 'is the date of the first roster import, not a real exit date']
const arg = (k) => process.argv.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const APPLY = process.argv.includes('--confirm')
const SHEET = arg('sheet')
const SNAPSHOT = arg('snapshot')
if (!SHEET) { console.error('--sheet=<json from fix_import_date_episode_ends_0923.py> is required'); process.exit(2) }
if (APPLY && !SNAPSHOT) { console.error('--confirm needs --snapshot=<file>'); process.exit(2) }

const env = Object.fromEntries(
  readFileSync(`${ROOT}/.env.local`, 'utf8').split('\n').filter(l => l.includes('=')).map(l => {
    const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')]
  })
)
const BASE = env.NEXT_PUBLIC_SUPABASE_URL
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
if (!BASE || !KEY) { console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local'); process.exit(1) }
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }

async function fetchAll(query) {
  const PAGE = 1000
  const out = []
  let expected = null
  for (let from = 0; ; from += PAGE) {
    const res = await fetch(`${BASE}/rest/v1/${query}`, { headers: { ...H, Prefer: 'count=exact', Range: `${from}-${from + PAGE - 1}` } })
    if (!res.ok) { console.error(`fetch failed: ${res.status} ${await res.text()}`); process.exit(1) }
    const total = Number((res.headers.get('content-range') || '').split('/')[1])
    if (expected === null && Number.isFinite(total)) expected = total
    const page = await res.json()
    out.push(...page)
    if (page.length < PAGE) break
  }
  if (expected !== null && out.length !== expected) { console.error(`ABORT: ${query.split('?')[0]} read ${out.length} of ${expected}`); process.exit(1) }
  return out
}
const nameKey = (s) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
const years = (a, b) => (Date.parse(b) - Date.parse(a)) / (365.25 * 86400e3)

// {by_code: {code: [{status, exits: {resigned, dismissed, backout, awol_permanent}}]}, by_name: {...}}
const sheet = JSON.parse(readFileSync(SHEET, 'utf8'))

async function plan() {
  const eps = await fetchAll(`employee_employment_episodes?end_date=in.(${END_DATES.join(',')})&exit_reason=not.is.null&exit_movement_id=is.null&select=id,employee_id,start_date,end_date,exit_reason,notes&order=id.asc`)
  // exit_movement_id=is.null: a stint closed by a movement filed in the app
  // ended on that movement's date for real — never touch or relabel it.
  const emp = new Map()
  const ids = [...new Set(eps.map(e => e.employee_id))]
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    for (const r of await fetchAll(`employees?id=in.(${ids.slice(i, i + IN_CHUNK_SIZE).join(',')})&select=id,guard_code,full_name&order=id.asc`)) emp.set(r.id, r)
  }
  // A codeless name is only an identity key when exactly one codeless guard carries it.
  const codeless = await fetchAll('employees?employee_type=eq.guard&or=(guard_code.is.null,guard_code.eq.)&select=id,full_name&order=id.asc')
  const codelessCount = new Map()
  for (const c of codeless) codelessCount.set(nameKey(c.full_name), (codelessCount.get(nameKey(c.full_name)) ?? 0) + 1)

  const fix = [], note = [], skip = []
  for (const e of eps) {
    const g = emp.get(e.employee_id)
    let rows
    if (g?.guard_code) {
      rows = sheet.by_code[g.guard_code] ?? []
      // One of the 22 codes the sheet gives to two or three people: the rows
      // may be someone else's, so no date from them is trustworthy.
      if (rows.length > 1) { skip.push([e, g, `guard code ${g.guard_code} is on ${rows.length} rows in the sheet`]); continue }
    } else if (codelessCount.get(nameKey(g?.full_name)) === 1) {
      // Prefer the sheet's codeless rows; otherwise the ONE sheet row anywhere with
      // this exact name (a guard codeless in the app can sit in the sheet under a
      // code the sheet gives to two people, e.g. [code removed] [name removed] / [name removed]).
      rows = sheet.by_name[nameKey(g.full_name)] ?? []
      if (rows.length === 0) {
        const anyRows = sheet.by_name_any[nameKey(g.full_name)] ?? []
        if (anyRows.length > 1) { skip.push([e, g, `${anyRows.length} sheet rows carry this name`]); continue }
        rows = anyRows
      }
    }
    else { skip.push([e, g, 'codeless name is shared by several records']); continue }
    const own = [...new Set(rows.map(r => r.exits[e.exit_reason]).filter(Boolean))]
    const any = [...new Set(rows.flatMap(r => Object.values(r.exits)).filter(Boolean))]
    const dates = own.length ? own : any
    if (rows.length === 0 || dates.length === 0) {
      if (NOTE_MARKS.some(m => (e.notes ?? '').includes(m))) continue // already marked
      note.push({ e, g }); continue
    }
    if (dates.length > 1) { skip.push([e, g, `sheet has several exit dates: ${dates.join(', ')}`]); continue }
    const d = dates[0]
    if (e.start_date && d < e.start_date) { skip.push([e, g, `sheet exit ${d} is before this stint's start ${e.start_date} (an earlier stint)`]); continue }
    if (d === e.end_date) continue // the stored date IS the sheet's exit date — already right
    fix.push({ e, g, d })
  }
  return { eps, fix, note, skip }
}

const { eps, fix, note, skip } = await plan()
const before = eps.filter(e => e.start_date).reduce((s, e) => s + years(e.start_date, e.end_date), 0)
const removed = fix.filter(f => f.e.start_date).reduce((s, f) => s + years(f.d, f.e.end_date), 0)
console.log(`episodes ending ${END_DATES.join('/')}: ${eps.length} | set real exit date: ${fix.length} | mark as placeholder: ${note.length} | skipped: ${skip.length}`)
console.log(`years of service credited by these episodes: ${before.toFixed(0)} -> ${(before - removed).toFixed(0)} after the fix`)
for (const f of fix.slice(0, 15)) console.log(`  FIX ${f.g?.guard_code ?? '—'} ${f.g?.full_name}: ${f.e.exit_reason} ${f.e.start_date ?? '?'} -> ${f.e.end_date} becomes ${f.d}`)
if (fix.length > 15) console.log(`  … ${fix.length - 15} more`)
if (process.env.SHOW_NOTES) for (const n of note.slice(0, +process.env.SHOW_NOTES)) console.log(`  NOTE ${n.g?.guard_code ?? '—'} ${n.g?.full_name}: ${n.e.exit_reason} from ${n.e.start_date ?? '?'} | sheet rows: ${JSON.stringify(n.g?.guard_code ? sheet.by_code[n.g.guard_code] : sheet.by_name[nameKey(n.g?.full_name)])}`)
for (const [e, g, why] of skip) console.log(`  SKIP ${g?.guard_code ?? '—'} ${g?.full_name}: ${why}`)

if (!APPLY) {
  console.log(`\nDRY RUN — nothing written. Re-run with --confirm --snapshot=<file>.`)
  process.exit(0)
}

writeFileSync(SNAPSHOT, JSON.stringify({ taken_at: new Date().toISOString(), episodes: [...fix.map(f => f.e), ...note.map(n => n.e)] }, null, 1))
console.log(`\nsnapshot written: ${SNAPSHOT}`)
let fixed = 0, noted = 0
const problems = []
async function patch(id, body) {
  const res = await fetch(`${BASE}/rest/v1/employee_employment_episodes?id=eq.${id}&end_date=in.(${END_DATES.join(',')})`, {
    method: 'PATCH', headers: { ...H, Prefer: 'return=representation' }, body: JSON.stringify(body),
  })
  if (!res.ok) return `${res.status} ${await res.text()}`
  const rows = await res.json()
  return rows.length === 1 ? null : `${rows.length} rows matched`
}
for (const f of fix) {
  const err = await patch(f.e.id, { end_date: f.d })
  if (err) problems.push(`${f.g?.full_name}: ${err}`); else fixed++
}
for (const n of note) {
  const err = await patch(n.e.id, { notes: n.e.notes ? `${n.e.notes}\n${noteFor(n.e.end_date)}` : noteFor(n.e.end_date) })
  if (err) problems.push(`${n.g?.full_name}: ${err}`); else noted++
}
console.log(`\nset real exit date ${fixed}/${fix.length} | marked as placeholder ${noted}/${note.length}`)
for (const p of problems) console.log(`  PROBLEM ${p}`)
process.exit(problems.length ? 3 : 0)
