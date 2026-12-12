// Backfill first/middle/last/suffix for the reseed inserts (this round + prior
// stragglers) from the 2026-09-18 reseed, using the app's vetted parseFullName
// (inverse of the canonical full_name trigger). Applies via REST PATCH (service
// role) so the BEFORE trigger trg_employees_sync_full_name recomputes full_name
// from the parts.
//
// SAFETY POSTURE (2026-09-22): DRY RUN BY DEFAULT — pass --confirm to write.
// The check that matters runs BEFORE any PATCH: for every candidate row we
// compute buildFullName(parseFullName(full_name)) locally and compare it to the
// stored full_name. Only rows that round-trip byte-identically are patched.
// The previous version PATCHed first and inspected the returned representation
// afterwards, so a non-round-tripping name was reported as an alarm one row
// AFTER it had already been rewritten — recoverable via trg_employees_name_audit,
// but only if someone noticed. Known non-round-tripping shapes, all reachable
// because the RPC insert path stores the sheet's name verbatim with null parts:
//   * internal double spaces ("Valdor, Kemin  B.") — parseFullName collapses them
//   * middle initial with no period ("Cruz, Juan B" -> "Cruz, Juan B.")
//   * placeholder middle ("N/A") — dropped by isPlaceholderNamePart
//   * single-letter first name ("Cruz, J") — parsed as a middle initial
// Those are canonicalisations, not corruption, but they are full_name rewrites
// and this script is not the place to decide them: it reports and skips.
//
// Run:
//     node scripts/backfill_name_parts_0918.mjs              # dry run, no writes
//     node scripts/backfill_name_parts_0918.mjs --confirm     # apply
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// Resolve THIS worktree from the script's own location — never a hardcoded
// sibling worktree: foundation can be many commits behind main, which would
// import a stale parseFullName and a stale .env.local.
const FOUND = join(dirname(fileURLToPath(import.meta.url)), '..')

// lib/employees.ts imports through the Next.js "@/*" path alias, which bare
// node cannot resolve (ERR_MODULE_NOT_FOUND: Cannot find package '@/lib') — the
// reason this backfill could not run at all on 2026-09-18. The hook teaches node
// the alias from tsconfig.json; node itself strips the types.
register('./alias-hook.mjs', import.meta.url)
const { parseFullName, buildFullName } = await import(`${FOUND}/lib/employees.ts`)

const APPLY = process.argv.includes('--confirm')

const env = Object.fromEntries(
  readFileSync(`${FOUND}/.env.local`, 'utf8')
    .split('\n').filter(l => l.includes('=')).map(l => {
      const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')]
    })
)
const BASE = env.NEXT_PUBLIC_SUPABASE_URL
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
if (!BASE || !KEY) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local')
  process.exit(1)
}
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }

// employee_type=eq.guard is deliberate: the RPC insert path hardcodes 'guard',
// and the ~12 office/supervisor rows that also carry null name-parts hold
// free-form "First Last" names, not the canonical "Last, First M." — running
// parseFullName over those would mangle them.
const SELECT = 'employees?employee_type=eq.guard&first_name=is.null&select=id,guard_code,full_name'

// Paginate explicitly and cross-check against count=exact. An unbounded
// PostgREST select is silently capped at max_rows (1000), and a capped read
// driving a batch write reports "patched N/N" against a truncated denominator.
const PAGE = 500
const rows = []
let expected = null
for (let from = 0; ; from += PAGE) {
  const res = await fetch(`${BASE}/rest/v1/${SELECT}&order=id.asc`, {
    headers: { ...H, Prefer: 'count=exact', Range: `${from}-${from + PAGE - 1}` },
  })
  if (!res.ok) {
    console.error(`fetch failed: ${res.status} ${await res.text()}`)
    process.exit(1)
  }
  const total = Number((res.headers.get('content-range') || '').split('/')[1])
  if (expected === null && Number.isFinite(total)) expected = total
  const page = await res.json()
  rows.push(...page)
  if (page.length < PAGE) break
}
if (expected !== null && rows.length !== expected) {
  console.error(`ABORT: fetched ${rows.length} rows but count=exact says ${expected} — refusing to write against a partial set.`)
  process.exit(1)
}
console.log(`selection: ${rows.length} guard row(s) with null name-parts (count=exact ${expected})\n`)

// ---- pre-flight: classify every row offline, before touching the database ----
// Mirrors NAME_PLACEHOLDER_TOKENS in lib/employees.ts, which is module-private.
// buildFullName drops a placeholder MIDDLE name, but a placeholder that lands in
// first_name ("Cruz, Juan N/A" -> first_name "Juan N/A") round-trips untouched,
// so the round-trip check alone cannot see it.
const PLACEHOLDER = new Set(['n/a', 'na', 'n.a.', 'none', '-', '–', '—', '.'])
const hasPlaceholderToken = (v) =>
  (v ?? '').split(/\s+/).some(t => PLACEHOLDER.has(t.trim().toLowerCase()))

const clean = []       // round-trips byte-identically and splits sanely -> safe to patch
const drift = []       // parts rebuild to a DIFFERENT full_name -> skip
const unparseable = [] // no last name -> buildFullName returns '' -> skip
const noFirst = []     // round-trips but first_name stays null -> would re-select forever
const placeholder = [] // a placeholder token folded into a real part -> skip
for (const r of rows) {
  const parts = parseFullName(r.full_name)
  const rebuilt = buildFullName(parts)
  if (!rebuilt) unparseable.push({ ...r, parts })
  else if (rebuilt !== r.full_name) drift.push({ ...r, parts, rebuilt })
  // A name with no comma and no space ("Velun") parses to last_name only and
  // rebuilds identically, so it passes the round-trip check — but the PATCH
  // leaves first_name null, the row stays in `first_name=is.null`, and every
  // future round re-patches it as a no-op. That is how the pre-existing
  // "long-standing" residents of this selection got there. Skip and report.
  else if (!parts.first_name) noFirst.push({ ...r, parts })
  else if (hasPlaceholderToken(parts.first_name) || hasPlaceholderToken(parts.middle_name)) {
    placeholder.push({ ...r, parts })
  } else clean.push({ ...r, parts })
}

const skippedCount = drift.length + unparseable.length + noFirst.length + placeholder.length
console.log(`pre-flight: ${clean.length} safe to patch | ${drift.length} would rewrite full_name | `
  + `${unparseable.length} unparseable | ${noFirst.length} no first_name | ${placeholder.length} placeholder token`)
for (const d of drift) {
  console.log(`  SKIP(drift) ${d.guard_code}: ${JSON.stringify(d.full_name)} -> ${JSON.stringify(d.rebuilt)}  parts=${JSON.stringify(d.parts)}`)
}
for (const u of unparseable) {
  console.log(`  SKIP(unparseable) ${u.guard_code}: ${JSON.stringify(u.full_name)} — parseFullName yielded no last_name, so this row can never leave the selection set`)
}
for (const n of noFirst) {
  console.log(`  SKIP(no first_name) ${n.guard_code}: ${JSON.stringify(n.full_name)} — round-trips, but patching leaves first_name null and the row re-selects every round; needs a real "Last, First" name at source`)
}
for (const p of placeholder) {
  console.log(`  SKIP(placeholder) ${p.guard_code}: ${JSON.stringify(p.full_name)} — a placeholder token would be stored as part of a real name; parts=${JSON.stringify(p.parts)}`)
}

// A generational suffix sitting before the comma ("Zunose Jr., Kazuce L.")
// parses into last_name and leaves suffix null. It round-trips, so the trigger
// is content, but the suffix column stays empty — a fix-at-source item for the
// Glide sheet, not something to paper over here.
const suffixInLast = clean.filter(c => !c.parts.suffix
  && /(^|\s)(jr|sr|ii|iii|iv|vi|vii|viii|ix|xi|xii)\.?$/i.test(c.parts.last_name || ''))
if (suffixInLast.length) {
  console.log(`\nnote: ${suffixInLast.length} row(s) carry the suffix inside last_name (suffix stays null; fix at source in Glide):`)
  for (const s of suffixInLast) console.log(`  ${s.guard_code}: last_name=${JSON.stringify(s.parts.last_name)}`)
}

if (!APPLY) {
  console.log(`\nDRY RUN — nothing written. ${clean.length} row(s) would be patched, ${skippedCount} skipped. Re-run with --confirm to apply.`)
  process.exit(skippedCount ? 3 : 0)
}

// ---- apply: only the rows proven to round-trip ----
let patched = 0, changedFullName = 0, failed = 0
const postDrift = []
for (const r of clean) {
  const res = await fetch(`${BASE}/rest/v1/employees?id=eq.${r.id}`, {
    method: 'PATCH',
    headers: { ...H, Prefer: 'return=representation' },
    body: JSON.stringify({
      first_name: r.parts.first_name, middle_name: r.parts.middle_name,
      last_name: r.parts.last_name, suffix: r.parts.suffix,
    }),
  })
  if (!res.ok) {
    failed++
    console.log(`  PATCH FAIL ${r.guard_code}: ${res.status} ${await res.text()}`)
    continue
  }
  const body = await res.json()
  // 0 rows back = the row moved out from under us between the read and the write
  // (deleted, or its first_name filled in by another session). Not fatal; a
  // re-run picks up whatever is still outstanding.
  if (!Array.isArray(body) || body.length === 0) {
    failed++
    console.log(`  PATCH MATCHED 0 ROWS ${r.guard_code} (id=${r.id}) — row changed since the read; re-run to reconcile`)
    continue
  }
  patched++
  // Belt and braces: the pre-flight should make this unreachable. If it fires,
  // parseFullName/buildFullName have diverged from the DB trigger
  // employee_canonical_full_name and that divergence is the bug to chase.
  if (body[0].full_name !== r.full_name) {
    changedFullName++
    postDrift.push({ code: r.guard_code, before: r.full_name, after: body[0].full_name, parts: r.parts })
  }
}

console.log(`\npatched ${patched}/${clean.length} | PATCH failures ${failed} | full_name drifted post-write ${changedFullName}`)
for (const d of postDrift) {
  console.log(`   POST-WRITE DRIFT ${d.code}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}  parts=${JSON.stringify(d.parts)}`)
}
console.log(`skipped ${skippedCount}: ${drift.length} drift, ${unparseable.length} unparseable, ${noFirst.length} no first_name, ${placeholder.length} placeholder`)
// Non-zero when anything needs a human: a skipped row, a failed PATCH, or a
// post-write drift that contradicts the pre-flight.
process.exit(changedFullName || failed || skippedCount ? 3 : 0)
