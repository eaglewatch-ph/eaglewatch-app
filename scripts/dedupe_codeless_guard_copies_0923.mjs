// Remove EXACT copies among codeless guard records (2026-09-23).
//
// The 2026-04-16 import created several identical records for some guards who
// have no guard code: same name, birth date, status, detachment, and one
// employment episode with the same start, end and exit reason. Measured on prod
// 2026-09-23: 54 such sets, 146 records, 92 of them surplus. None is active,
// and the only thing that references any of them is the derived
// experience_milestone_awards table — so each copy double-counts that guard in
// Guard Experience analytics and in every terminal-status count, and makes the
// reseed's exact-name match for their sheet row ambiguous.
//
// What this does NOT touch: records that merely share a name — the 2026-04-25
// login stubs (a separate, later step), any guard WITH a code, and any stint
// that carries a code. A reapplied guard keeps every stint: e.g. a guard
// whose later stint is coded is untouched and the earlier codeless stint is kept once
// rather than five times — two stints never share a hire date, so they are
// never grouped. A set whose copies name different posts/positions is skipped.
//
// Which copy survives: the one that knows the most — the import filled the
// stint's post on ONE copy per set (50 of 54) — then one with milestone awards,
// then the lowest id. Deleting a copy
// cascades its episode, status/name audit rows and milestone awards; every
// other foreign key to employees is NO ACTION, so a copy that has picked up a
// real reference since the dry run makes the DELETE fail rather than orphan it.
//
// SAFETY: dry run by default. --confirm first writes a JSON snapshot of every
// record to be deleted plus its episode, awards and audit rows (for exact
// re-insertion), then deletes in chunks of IN_CHUNK_SIZE with a row-count check
// per chunk, then re-reads to prove no set still has a copy.
//
//     node scripts/dedupe_codeless_guard_copies_0923.mjs
//     node scripts/dedupe_codeless_guard_copies_0923.mjs --confirm --snapshot=/path/to/before.json
import { readFileSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
register('./alias-hook.mjs', import.meta.url)
const { IN_CHUNK_SIZE } = await import('@/lib/supabase/chunked-in')

const APPLY = process.argv.includes('--confirm')
const SNAPSHOT = process.argv.find(a => a.startsWith('--snapshot='))?.slice('--snapshot='.length)
if (APPLY && !SNAPSHOT) {
  console.error('--confirm needs --snapshot=<file> (outside the repo: it holds personal data)')
  process.exit(2)
}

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
const inList = (ids) => `in.(${ids.join(',')})`
async function fetchByIds(table, col, ids, select = '*') {
  const out = []
  for (let i = 0; i < ids.length; i += IN_CHUNK_SIZE) {
    out.push(...await fetchAll(`${table}?${col}=${inList(ids.slice(i, i + IN_CHUNK_SIZE))}&select=${select}&order=${col}.asc`))
  }
  return out
}

async function plan() {
  // guard_code null OR '' — both shapes exist.
  const guards = await fetchAll('employees?employee_type=eq.guard&or=(guard_code.is.null,guard_code.eq.)&select=id,full_name,status,birth_date,detachment_id,created_at&order=id.asc')
  const ids = guards.map(g => g.id)
  const episodes = await fetchByIds('employee_employment_episodes', 'employee_id', ids, 'employee_id,start_date,end_date,exit_reason,guard_code,detachment_id,position')
  const awards = await fetchByIds('experience_milestone_awards', 'employee_id', ids, 'employee_id')
  const epsBy = new Map()
  for (const e of episodes) epsBy.set(e.employee_id, [...(epsBy.get(e.employee_id) ?? []), e])
  const awarded = new Set(awards.map(a => a.employee_id))

  const sets = new Map()
  for (const g of guards) {
    const eps = epsBy.get(g.id) ?? []
    if (eps.length !== 1) continue // only single-episode records are compared
    const e = eps[0]
    // A stint that carries a guard code (an old code of a reapplied guard) is
    // identity evidence, not a copy — never group it.
    if (e.guard_code) continue
    const key = JSON.stringify([
      g.full_name.replace(/\s+/g, ' ').trim().toLowerCase(), g.birth_date, g.status, g.detachment_id,
      g.created_at.slice(0, 10), e.start_date, e.end_date, e.exit_reason,
    ])
    sets.set(key, [...(sets.get(key) ?? []), g])
  }
  const keep = [], remove = [], conflicted = []
  for (const members of sets.values()) {
    if (members.length < 2) continue
    // Keep the copy that knows the most: the import filled the stint's post on
    // ONE copy per set (50 of 54 on 2026-09-23) and left the others blank. A
    // set whose copies name DIFFERENT posts or positions is not a set of copies.
    const ep = (m) => epsBy.get(m.id)[0]
    const posts = new Set(members.map(m => ep(m).detachment_id).filter(Boolean))
    const positions = new Set(members.map(m => ep(m).position).filter(Boolean))
    if (posts.size > 1 || positions.size > 1) { conflicted.push(members[0].full_name); continue }
    const info = (m) => (ep(m).detachment_id ? 2 : 0) + (ep(m).position ? 2 : 0) + (awarded.has(m.id) ? 1 : 0)
    const survivor = members.reduce((best, m) => (info(m) > info(best) ? m : best)) // ties: lowest id
    keep.push({ ...survivor, keptPost: !!ep(survivor).detachment_id })
    remove.push(...members.filter(m => m.id !== survivor.id).map(m => ({ ...m, keep: survivor.id })))
  }
  if (conflicted.length) console.log(`left alone — copies disagree on post/position: ${conflicted.join(', ')}`)
  return { keep, remove }
}

const { keep, remove } = await plan()
console.log(`exact-copy sets: ${keep.length} | records to remove: ${remove.length} | names: ${new Set(keep.map(k => k.full_name)).size}`)
for (const k of keep) {
  const n = remove.filter(r => r.keep === k.id).length
  console.log(`  ${k.full_name} [${k.status}] — keep ${k.id.slice(0, 8)}${k.keptPost ? ' (has post)' : ''}, remove ${n}`)
}

if (!APPLY) {
  console.log(`\nDRY RUN — nothing deleted. Re-run with --confirm --snapshot=<file> to remove ${remove.length} record(s).`)
  process.exit(0)
}

// ---- snapshot everything the cascade will take, then delete ----
const rids = remove.map(r => r.id)
const snapshot = {
  taken_at: new Date().toISOString(),
  employees: await fetchByIds('employees', 'id', rids),
  employee_employment_episodes: await fetchByIds('employee_employment_episodes', 'employee_id', rids),
  experience_milestone_awards: await fetchByIds('experience_milestone_awards', 'employee_id', rids),
  employees_status_audit: await fetchByIds('employees_status_audit', 'employee_id', rids),
  employees_name_audit: await fetchByIds('employees_name_audit', 'employee_id', rids),
  survivor_of: Object.fromEntries(remove.map(r => [r.id, r.keep])),
}
if (snapshot.employees.length !== rids.length) { console.error(`ABORT: snapshot read ${snapshot.employees.length} of ${rids.length} records`); process.exit(1) }
writeFileSync(SNAPSHOT, JSON.stringify(snapshot, null, 1))
console.log(`\nsnapshot written: ${SNAPSHOT}`)

let deleted = 0
for (let i = 0; i < rids.length; i += IN_CHUNK_SIZE) {
  const chunk = rids.slice(i, i + IN_CHUNK_SIZE)
  // Re-assert the codeless guard shape in the filter itself, so a record that
  // gained a code since the plan was made is not deleted.
  const res = await fetch(`${BASE}/rest/v1/employees?id=${inList(chunk)}&employee_type=eq.guard&or=(guard_code.is.null,guard_code.eq.)`, {
    method: 'DELETE', headers: { ...H, Prefer: 'return=representation' },
  })
  if (!res.ok) { console.error(`DELETE failed at chunk ${i / IN_CHUNK_SIZE}: ${res.status} ${await res.text()}`); break }
  const body = await res.json()
  deleted += body.length
  if (body.length !== chunk.length) console.error(`  chunk ${i / IN_CHUNK_SIZE}: deleted ${body.length} of ${chunk.length}`)
}

const after = await plan()
console.log(`\ndeleted ${deleted}/${rids.length} | exact-copy sets remaining: ${after.keep.length}`)
process.exit(deleted === rids.length && after.keep.length === 0 ? 0 : 3)
