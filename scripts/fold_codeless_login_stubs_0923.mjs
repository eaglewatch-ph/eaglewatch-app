// Fold the 2026-04-25 codeless "login stubs" into the guard record they
// duplicate, then delete the stub (2026-09-23).
//
// WHAT THE STUBS ARE. scripts/build_roster_seed.py loaded a 2026-04-25 Glide
// export (name, code, contact, email only) to support email login auto-link.
// Its 55 codeless rows — one per name, each with a generated company email —
// became codeless guard records alongside the 2026-04-16 import's record for
// the same person. Evidence they are the SAME people, measured 2026-09-23:
//   * the export has exactly one codeless row per name (55 distinct / 55);
//   * no stub has a user_id, a linked user, or an auth account for its email;
//   * the only thing a stub has that its April record lacks is that email;
//   * their stint end dates take only reseed run dates (05-27 / 07-06 / 07-21);
//   * across all 91 FKs to employees, a stub is referenced only by its own
//     (cascading) employment episode and status-audit rows.
// Why it matters: the reseed finds a codeless sheet row by EXACT name, and it
// has been updating the stub instead of the real record — which is how eight
// guards came to read "backout" while the sheet says dismissed/resigned.
//
// SCOPE: a stub is folded only when its exact name matches exactly ONE
// codeless 2026-04-16 record and NO coded guard (a coded namesake — e.g.
// a reapplied guard — needs a human). 50 pairs on 2026-09-23.
//
// PER PAIR, in an order that is safe to interrupt:
//   1. clear the stub's email, 2. set it on the kept record where that is
//   still empty, 3. delete the stub (its episode and status-audit rows
//   cascade; every other FK is NO ACTION, so a stub that has gained a real
//   reference makes the DELETE fail instead of orphaning anything).
// Each write re-asserts the shape it expects in its own filter, so a row that
// changed since the plan is skipped rather than overwritten.
//
// SAFETY: dry run by default; --confirm requires --snapshot=<file> (outside
// the repo — personal data) and writes every stub plus its episode and audit
// rows, and the kept records, before touching anything.
//
//     node scripts/fold_codeless_login_stubs_0923.mjs
//     node scripts/fold_codeless_login_stubs_0923.mjs --confirm --snapshot=/path/to/before.json
import { readFileSync, writeFileSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
register('./alias-hook.mjs', import.meta.url)
const { IN_CHUNK_SIZE } = await import('@/lib/supabase/chunked-in')

const STUB_DAY = '2026-04-25'
const KEPT_DAY = '2026-04-16'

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
const nameKey = (s) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
const day = (ts) => ts.slice(0, 10)

async function plan() {
  const guards = await fetchAll('employees?employee_type=eq.guard&select=id,guard_code,full_name,status,email,user_id,linked_user_ids,created_at&order=id.asc')
  const codedNames = new Set(guards.filter(g => g.guard_code).map(g => nameKey(g.full_name)))
  const codeless = guards.filter(g => !g.guard_code)
  const keptBy = new Map()
  for (const g of codeless.filter(g => day(g.created_at) === KEPT_DAY)) {
    const k = nameKey(g.full_name); keptBy.set(k, [...(keptBy.get(k) ?? []), g])
  }
  const pairs = [], skipped = []
  for (const s of codeless.filter(g => day(g.created_at) === STUB_DAY)) {
    const k = nameKey(s.full_name)
    const kept = keptBy.get(k) ?? []
    if (kept.length === 0) continue // not a duplicate of anything — out of scope
    if (codedNames.has(k)) { skipped.push([s, 'a coded guard has this name (possible reapplied guard)']); continue }
    if (kept.length > 1) { skipped.push([s, `${kept.length} kept records share this name`]); continue }
    if (s.user_id || (s.linked_user_ids ?? []).length) { skipped.push([s, 'stub is linked to a login']); continue }
    const kp = kept[0]
    if (s.email && kp.email && s.email.toLowerCase() !== kp.email.toLowerCase()) { skipped.push([s, 'stub and kept record carry different emails']); continue }
    pairs.push({ stub: s, kept: kp, carryEmail: s.email && !kp.email ? s.email : null })
  }
  // An email must not already belong to someone else.
  const emails = new Map(guards.filter(g => g.email).map(g => [g.email.toLowerCase(), g.id]))
  for (const p of [...pairs]) {
    if (!p.carryEmail) continue
    const owner = emails.get(p.carryEmail.toLowerCase())
    if (owner && owner !== p.stub.id) { pairs.splice(pairs.indexOf(p), 1); skipped.push([p.stub, 'its email is already on another record']) }
  }
  return { pairs, skipped }
}

const { pairs, skipped } = await plan()
console.log(`pairs to fold: ${pairs.length} | emails to carry: ${pairs.filter(p => p.carryEmail).length} | skipped: ${skipped.length}`)
for (const p of pairs) {
  const moved = p.stub.status !== p.kept.status ? ` (stub said ${p.stub.status}, kept record says ${p.kept.status})` : ''
  console.log(`  ${p.kept.full_name} — keep ${p.kept.id.slice(0, 8)} [${p.kept.status}], delete stub ${p.stub.id.slice(0, 8)}${moved}`)
}
for (const [s, why] of skipped) console.log(`  SKIP ${s.full_name}: ${why}`)

if (!APPLY) {
  console.log(`\nDRY RUN — nothing written. Re-run with --confirm --snapshot=<file> to fold ${pairs.length} stub(s).`)
  process.exit(0)
}

// ---- snapshot, then fold pair by pair ----
const sids = pairs.map(p => p.stub.id)
const snapshot = {
  taken_at: new Date().toISOString(),
  stubs: await fetchByIds('employees', 'id', sids),
  stub_episodes: await fetchByIds('employee_employment_episodes', 'employee_id', sids),
  stub_status_audit: await fetchByIds('employees_status_audit', 'employee_id', sids),
  stub_name_audit: await fetchByIds('employees_name_audit', 'employee_id', sids),
  stub_milestone_awards: await fetchByIds('experience_milestone_awards', 'employee_id', sids),
  kept_before: await fetchByIds('employees', 'id', pairs.map(p => p.kept.id), 'id,full_name,email,status'),
  pairs: pairs.map(p => ({ stub: p.stub.id, kept: p.kept.id, carried_email: p.carryEmail })),
}
if (snapshot.stubs.length !== sids.length) { console.error(`ABORT: snapshot read ${snapshot.stubs.length} of ${sids.length} stubs`); process.exit(1) }
writeFileSync(SNAPSHOT, JSON.stringify(snapshot, null, 1))
console.log(`\nsnapshot written: ${SNAPSHOT}`)

async function write(method, query, body) {
  const res = await fetch(`${BASE}/rest/v1/${query}`, {
    method, headers: { ...H, Prefer: 'return=representation' }, body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) return { error: `${res.status} ${await res.text()}` }
  return { rows: await res.json() }
}
const STUB_FILTER = (id) => `employees?id=eq.${id}&employee_type=eq.guard&or=(guard_code.is.null,guard_code.eq.)&created_at=gte.${STUB_DAY}T00:00:00Z&created_at=lt.2026-04-26T00:00:00Z`

let folded = 0, emailsCarried = 0
const problems = []
for (const p of pairs) {
  const label = p.kept.full_name
  if (p.carryEmail) {
    const a = await write('PATCH', STUB_FILTER(p.stub.id), { email: null })
    if (a.error || a.rows.length !== 1) { problems.push(`${label}: clearing stub email — ${a.error ?? `${a.rows.length} rows`}`); continue }
    const b = await write('PATCH', `employees?id=eq.${p.kept.id}&email=is.null`, { email: p.carryEmail })
    if (b.error || b.rows.length !== 1) { problems.push(`${label}: setting kept email — ${b.error ?? `${b.rows.length} rows`} (email is in the snapshot)`); continue }
    emailsCarried++
  }
  const c = await write('DELETE', STUB_FILTER(p.stub.id))
  if (c.error || c.rows.length !== 1) { problems.push(`${label}: deleting stub — ${c.error ?? `${c.rows.length} rows`}`); continue }
  folded++
}

const after = await plan()
console.log(`\nfolded ${folded}/${pairs.length} | emails carried ${emailsCarried} | foldable pairs remaining: ${after.pairs.length}`)
for (const m of problems) console.log(`  PROBLEM ${m}`)
process.exit(folded === pairs.length && after.pairs.length === 0 ? 0 : 3)
