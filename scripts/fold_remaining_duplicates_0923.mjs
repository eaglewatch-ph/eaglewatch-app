// RETIRED - DO NOT RE-RUN. The names in this file (SPECS below) are synthetic
// placeholders that replaced real people's names on 2026-10-12, so every lookup
// here would match nothing. The file is kept only as a record of its 2026-09-23
// production run, and it refuses to run (the guard right after the imports).
//
// The three duplicate guard records fold_codeless_login_stubs_0923.mjs left
// alone on purpose, each resolved by hand on 2026-09-23 (same fold: carry the
// email the kept record lacks, then delete the copy; snapshot first).
//
//  1. First case - a second codeless record INSERTED by the 2026-07-27
//     reseed: the sheet spells the name with a double space, so the exact-name
//     match missed and the row was inserted (the codeless-unmatched drop that
//     now prevents this landed 2026-08-12). Same birth date, same single stint
//     (one short stint ending in a backout) as the 2026-04-16 record.
//  2. Second case - the 2026-04-25 login stub of a CODELESS 2015 record.
//     Skipped by the general fold because a coded namesake exists: the same
//     guard's later, coded stint after reapplying. That coded record is not
//     touched and keeps its own (different) email; only the stub goes.
//  3. Third case - the 2026-04-25 login stub of a 2026-04-16 record, whose
//     guard_code is the literal junk value "Unknown" (so it counted as a coded
//     namesake). Only the stub goes.
//
// Each spec must resolve to exactly one copy and one keeper, both with the
// expected shape, or the whole run stops before writing anything. Across all
// 91 FKs to employees the three copies are referenced only by their own
// cascading episode / status-audit / name-audit rows (checked 2026-09-23).
//
//     node scripts/fold_remaining_duplicates_0923.mjs
//     node scripts/fold_remaining_duplicates_0923.mjs --confirm --snapshot=/path/to/before.json
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// Retired: refuse before anything reads .env.local or touches Supabase (the imports above are
// node built-ins with no side effects, so nothing has run yet).
console.error(
  "RETIRED: the names in this file are synthetic placeholders that replaced real people's names on 2026-10-12; " +
  'this script is kept only as a record of its 2026-09-23 production run and must not be re-run.',
)
process.exit(2)

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const APPLY = process.argv.includes('--confirm')
const SNAPSHOT = process.argv.find(a => a.startsWith('--snapshot='))?.slice('--snapshot='.length)
if (APPLY && !SNAPSHOT) { console.error('--confirm needs --snapshot=<file> (outside the repo: personal data)'); process.exit(2) }

const env = Object.fromEntries(
  readFileSync(`${ROOT}/.env.local`, 'utf8').split('\n').filter(l => l.includes('=')).map(l => {
    const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')]
  })
)
const BASE = env.NEXT_PUBLIC_SUPABASE_URL
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
if (!BASE || !KEY) { console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local'); process.exit(1) }
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }

async function get(query) {
  const res = await fetch(`${BASE}/rest/v1/${query}`, { headers: H })
  if (!res.ok) { console.error(`fetch failed: ${res.status} ${await res.text()}`); process.exit(1) }
  return res.json()
}
const day = (ts) => ts.slice(0, 10)
const codeless = (r) => !r.guard_code

const SPECS = [
  { name: 'Valdor, Kemin B.', copy: r => codeless(r) && day(r.created_at) === '2026-07-27', keep: r => codeless(r) && day(r.created_at) === '2026-04-16', sameStint: true },
  { name: 'Pelvado, Sorin A.', copy: r => codeless(r) && day(r.created_at) === '2026-04-25', keep: r => codeless(r) && day(r.created_at) === '2026-04-16' },
  { name: 'Kazuya, Nobara', copy: r => codeless(r) && day(r.created_at) === '2026-04-25', keep: r => r.guard_code === 'Unknown' && day(r.created_at) === '2026-04-16' },
]

const plan = []
for (const s of SPECS) {
  // ilike with the surname only, then an exact whitespace-collapsed compare in JS
  // (the [name removed] copy's stored spelling differs only in internal spacing).
  const surname = s.name.split(',')[0]
  const rows = (await get(`employees?employee_type=eq.guard&full_name=ilike.${encodeURIComponent(surname + ',*')}&select=id,guard_code,full_name,email,user_id,linked_user_ids,birth_date,created_at&order=id.asc`))
    .filter(r => r.full_name.replace(/\s+/g, ' ').trim().toLowerCase() === s.name.toLowerCase())
  const copies = rows.filter(s.copy), keeps = rows.filter(s.keep)
  if (copies.length !== 1 || keeps.length !== 1) { console.error(`ABORT ${s.name}: expected 1 copy + 1 keeper, found ${copies.length} + ${keeps.length}`); process.exit(1) }
  const [copy] = copies, [keep] = keeps
  if (copy.user_id || (copy.linked_user_ids ?? []).length) { console.error(`ABORT ${s.name}: the copy is linked to a login`); process.exit(1) }
  if (copy.email && keep.email && copy.email.toLowerCase() !== keep.email.toLowerCase()) { console.error(`ABORT ${s.name}: copy and keeper carry different emails`); process.exit(1) }
  if (s.sameStint) {
    const [a, b] = await Promise.all([copy, keep].map(r => get(`employee_employment_episodes?employee_id=eq.${r.id}&select=start_date,end_date,exit_reason`)))
    if (copy.birth_date !== keep.birth_date || JSON.stringify(a) !== JSON.stringify(b)) { console.error(`ABORT ${s.name}: birth date or stint differs — not a copy`); process.exit(1) }
  }
  const carry = copy.email && !keep.email ? copy.email : null
  if (carry) {
    const owners = await get(`employees?email=ilike.${encodeURIComponent(carry)}&select=id`)
    if (owners.some(o => o.id !== copy.id)) { console.error(`ABORT ${s.name}: ${carry} is already on another record`); process.exit(1) }
  }
  plan.push({ name: s.name, copy, keep, carry })
  console.log(`  ${s.name}: keep ${keep.id.slice(0, 8)} [${keep.guard_code ?? 'no code'}, ${day(keep.created_at)}], delete ${copy.id.slice(0, 8)} [${day(copy.created_at)}]${carry ? `, carry email ${carry}` : ''}`)
}

if (!APPLY) { console.log(`\nDRY RUN — nothing written. Re-run with --confirm --snapshot=<file>.`); process.exit(0) }

const ids = plan.map(p => p.copy.id).join(',')
writeFileSync(SNAPSHOT, JSON.stringify({
  taken_at: new Date().toISOString(),
  copies: await get(`employees?id=in.(${ids})`),
  copy_episodes: await get(`employee_employment_episodes?employee_id=in.(${ids})`),
  copy_status_audit: await get(`employees_status_audit?employee_id=in.(${ids})`),
  copy_name_audit: await get(`employees_name_audit?employee_id=in.(${ids})`),
  keepers_before: await get(`employees?id=in.(${plan.map(p => p.keep.id).join(',')})&select=id,full_name,email`),
  plan: plan.map(p => ({ copy: p.copy.id, keep: p.keep.id, carried_email: p.carry })),
}, null, 1))
console.log(`\nsnapshot written: ${SNAPSHOT}`)

async function write(method, query, body) {
  const res = await fetch(`${BASE}/rest/v1/${query}`, { method, headers: { ...H, Prefer: 'return=representation' }, body: body ? JSON.stringify(body) : undefined })
  if (!res.ok) return `${res.status} ${await res.text()}`
  const rows = await res.json()
  return rows.length === 1 ? null : `${rows.length} rows matched`
}
let done = 0
for (const p of plan) {
  const copyFilter = `employees?id=eq.${p.copy.id}&employee_type=eq.guard&or=(guard_code.is.null,guard_code.eq.)`
  let err = null
  if (p.carry) err = await write('PATCH', copyFilter, { email: null }) ?? await write('PATCH', `employees?id=eq.${p.keep.id}&email=is.null`, { email: p.carry })
  if (!err) err = await write('DELETE', copyFilter)
  if (err) console.log(`  PROBLEM ${p.name}: ${err}`); else done++
}
console.log(`\nfolded ${done}/${plan.length}`)
process.exit(done === plan.length ? 0 : 3)
