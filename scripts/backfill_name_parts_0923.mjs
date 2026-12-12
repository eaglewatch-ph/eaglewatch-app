// Name-parts backfill — the NEWEST of the backfill_name_parts_* series, so copy
// THIS one when bumping for the next reseed round. Two selections, one run:
//
//  A. Reseed inserts with null name-parts (what every round's copy has done):
//     parse full_name with the app's parseFullName and PATCH the four parts;
//     the BEFORE trigger trg_employees_sync_full_name then recomputes full_name.
//
//  B. (new 2026-09-23) Guards whose SURNAME still carries a generational suffix
//     ("[name removed] Jr." / "[name removed] III") with the suffix column empty — the Glide shape
//     "Zunose Jr., Kazuce L." that parseFullName read into last_name until it
//     learned to lift it (liftSurnameSuffix). 72 on prod on 2026-09-23: 43 II/III
//     from the April import (which cleaned up "Jr." only) + ~2 per reseed round.
//     Only last_name and suffix are PATCHed — never re-parsed from full_name,
//     which shows the middle name as an initial and would truncate a stored
//     full middle name.
//
// SAFETY POSTURE: DRY RUN BY DEFAULT — pass --confirm to write. Everything is
// classified offline BEFORE any PATCH, and the one full_name rewrite either
// selection may cause is predicted exactly and compared with what the trigger
// returns. Rows the pre-flight cannot vouch for are reported and skipped:
//   * A: a parse that rebuilds to a different full_name, EXCEPT the one
//     rewrite this run exists to make — the suffix moving from before the comma
//     to the end ("Zunose Jr., Kazuce L." -> "Zunose, Kazuce L. Jr."). Every
//     other difference (double spaces, "N/A" middles, a missing period) is a
//     canonicalisation this script does not decide.
//   * A: no first_name after parsing (re-selects forever), or a placeholder
//     token folded into a real part.
//   * B: CODELESS rows. The reseed RPC matches a codeless sheet row to the DB by
//     exact lower(trim(full_name)); renaming one would detach it from its sheet
//     row. Coded rows match by guard_code, and reseed_name_code_guard.py already
//     treats suffix placement as the same name (its "Race Jr, Leguba S." self-test).
//   * B: a row whose stored parts do not rebuild to its stored full_name today —
//     something else is already off with it.
//
// Run:
//     node scripts/backfill_name_parts_0923.mjs              # dry run, no writes
//     node scripts/backfill_name_parts_0923.mjs --confirm     # apply
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// Resolve THIS worktree from the script's own location — never a hardcoded
// sibling worktree: foundation can be many commits behind main, which would
// import a stale parseFullName and a stale .env.local.
const FOUND = join(dirname(fileURLToPath(import.meta.url)), '..')

register('./alias-hook.mjs', import.meta.url)
const { parseFullName, buildFullName, liftSurnameSuffix, normalizeSuffix } = await import('@/lib/employees')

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

// Paginate explicitly and cross-check against count=exact. An unbounded
// PostgREST select is silently capped at max_rows (1000), and a capped read
// driving a batch write reports "patched N/N" against a truncated denominator.
async function fetchAll(query) {
  const PAGE = 500
  const out = []
  let expected = null
  for (let from = 0; ; from += PAGE) {
    const res = await fetch(`${BASE}/rest/v1/${query}&order=id.asc`, {
      headers: { ...H, Prefer: 'count=exact', Range: `${from}-${from + PAGE - 1}` },
    })
    if (!res.ok) {
      console.error(`fetch failed: ${res.status} ${await res.text()}`)
      process.exit(1)
    }
    const total = Number((res.headers.get('content-range') || '').split('/')[1])
    if (expected === null && Number.isFinite(total)) expected = total
    const page = await res.json()
    out.push(...page)
    if (page.length < PAGE) break
  }
  if (expected !== null && out.length !== expected) {
    console.error(`ABORT: fetched ${out.length} rows but count=exact says ${expected} — refusing to write against a partial set.`)
    process.exit(1)
  }
  return out
}

// Module-private in lib/employees.ts (NAME_PLACEHOLDER_TOKENS). buildFullName
// drops a placeholder MIDDLE name, but one that lands in first_name ("Cruz,
// Juan N/A" -> first_name "Juan N/A") round-trips untouched.
const PLACEHOLDER = new Set(['n/a', 'na', 'n.a.', 'none', '-', '–', '—', '.'])
const hasPlaceholderToken = (v) =>
  (v ?? '').split(/\s+/).some(t => PLACEHOLDER.has(t.trim().toLowerCase()))

// The expected full_name after lifting a suffix that sits before the comma, by
// plain string surgery — derived independently of parseFullName on purpose, so
// agreeing with it is evidence rather than a tautology.
const SUFFIX_BEFORE_COMMA = /^(.*?\S)\s+(jr\.?|sr\.?|ii|iii|iv|vi|vii|viii|ix|xi|xii)\s*,\s*(.+)$/i
const CANON_SUFFIX = { jr: 'Jr.', 'jr.': 'Jr.', sr: 'Sr.', 'sr.': 'Sr.' }
function suffixMovedToEnd(fullName) {
  const m = SUFFIX_BEFORE_COMMA.exec(fullName.replace(/\s+/g, ' ').trim())
  if (!m) return null
  return `${m[1]}, ${m[3]} ${CANON_SUFFIX[m[2].toLowerCase()] ?? m[2]}`
}

// The SQL builder employee_canonical_full_name only appends these suffixes; the
// TS SUFFIX_TOKENS also knows ix/xi/xii. A suffix outside this set would be
// stored in the column but silently dropped from full_name by the trigger.
const SQL_SUFFIXES = new Set(['jr', 'sr', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii'])
const sqlAppends = (sfx) => !sfx || SQL_SUFFIXES.has(sfx.replace(/\./g, '').toLowerCase())

// ---------------------------------------------------------------- selection A
// employee_type=eq.guard is deliberate: the RPC insert path hardcodes 'guard',
// and the ~12 office/supervisor rows that also carry null name-parts hold
// free-form "First Last" names — parseFullName would mangle them.
const rowsA = await fetchAll('employees?employee_type=eq.guard&first_name=is.null&select=id,guard_code,full_name')
console.log(`A: ${rowsA.length} guard row(s) with null name-parts`)

const planA = [], skipA = []
for (const r of rowsA) {
  const parts = parseFullName(r.full_name)
  const rebuilt = buildFullName(parts)
  const moved = suffixMovedToEnd(r.full_name)
  if (!rebuilt) skipA.push({ r, why: 'unparseable — no last_name' })
  else if (rebuilt !== r.full_name && rebuilt !== moved) skipA.push({ r, why: `would rewrite full_name -> ${JSON.stringify(rebuilt)}` })
  else if (!parts.first_name) skipA.push({ r, why: 'no first_name — re-selects every round; needs a real "Last, First" at source' })
  else if (hasPlaceholderToken(parts.first_name) || hasPlaceholderToken(parts.middle_name)) skipA.push({ r, why: 'placeholder token in a real name part' })
  else if (!sqlAppends(parts.suffix)) skipA.push({ r, why: `suffix ${JSON.stringify(parts.suffix)} is not one the DB trigger renders` })
  else planA.push({ r, patch: { first_name: parts.first_name, middle_name: parts.middle_name, last_name: parts.last_name, suffix: parts.suffix }, expect: rebuilt })
}

// ---------------------------------------------------------------- selection B
// last_name ending in a suffix token. imatch is Postgres ~*; the pre-flight
// below re-checks every row with liftSurnameSuffix, so the regex only has to
// be a superset.
const SUFFIX_RE = encodeURIComponent('\\s(jr|sr|ii|iii|iv|vi|vii|viii|ix|xi|xii)\\.?$')
const rowsB = await fetchAll(`employees?employee_type=eq.guard&first_name=not.is.null&last_name=imatch.${SUFFIX_RE}&select=id,guard_code,full_name,first_name,middle_name,last_name,suffix`)
console.log(`B: ${rowsB.length} guard row(s) with a suffix inside last_name`)

const planB = [], skipB = []
for (const r of rowsB) {
  const lifted = liftSurnameSuffix(r.last_name)
  const stored = { first_name: r.first_name, middle_name: r.middle_name, last_name: r.last_name, suffix: r.suffix }
  if (!lifted) { skipB.push({ r, why: 'regex matched but liftSurnameSuffix found nothing to lift' }); continue }
  if (!r.guard_code) { skipB.push({ r, why: 'codeless — renaming would detach it from its sheet row (matched by exact name)' }); continue }
  // A suffix already in the suffix column must be the SAME one, or this is not
  // a misplaced suffix but two different claims.
  if (normalizeSuffix(r.suffix) && normalizeSuffix(r.suffix) !== lifted.suffix) { skipB.push({ r, why: `suffix column says ${JSON.stringify(r.suffix)}, surname says ${JSON.stringify(lifted.suffix)}` }); continue }
  if (!sqlAppends(lifted.suffix)) { skipB.push({ r, why: `suffix ${JSON.stringify(lifted.suffix)} is not one the DB trigger renders` }); continue }
  if (buildFullName(stored) !== r.full_name) { skipB.push({ r, why: `stored parts do not rebuild to the stored full_name today (${JSON.stringify(buildFullName(stored))})` }); continue }
  const next = { ...stored, last_name: lifted.last_name, suffix: lifted.suffix }
  planB.push({ r, patch: { last_name: next.last_name, suffix: next.suffix }, expect: buildFullName(next) })
}

// ------------------------------------------------------------------- report
const skipped = [...skipA.map(s => ['A', s]), ...skipB.map(s => ['B', s])]
console.log(`\npre-flight: A ${planA.length} to patch, ${skipA.length} skipped | B ${planB.length} to patch, ${skipB.length} skipped`)
for (const [sel, { r, why }] of skipped) console.log(`  SKIP(${sel}) ${r.guard_code ?? '—'} ${JSON.stringify(r.full_name)}: ${why}`)
const renames = [...planA, ...planB].filter(p => p.expect !== p.r.full_name)
console.log(`\nfull_name will change on ${renames.length} row(s) (suffix moved to the end):`)
for (const p of renames) console.log(`  ${p.r.guard_code ?? '—'}: ${JSON.stringify(p.r.full_name)} -> ${JSON.stringify(p.expect)}`)

if (!APPLY) {
  console.log(`\nDRY RUN — nothing written. ${planA.length + planB.length} row(s) would be patched, ${skipped.length} skipped. Re-run with --confirm to apply.`)
  process.exit(skipped.length ? 3 : 0)
}

// -------------------------------------------------------------------- apply
let patched = 0, failed = 0
const mismatch = []
for (const { r, patch, expect } of [...planA, ...planB]) {
  // Guard on the values the pre-flight read, so a row edited in the app between
  // the read and the write is left alone instead of overwritten.
  const res = await fetch(`${BASE}/rest/v1/employees?id=eq.${r.id}&full_name=eq.${encodeURIComponent(r.full_name)}`, {
    method: 'PATCH',
    headers: { ...H, Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  })
  if (!res.ok) { failed++; console.log(`  PATCH FAIL ${r.guard_code}: ${res.status} ${await res.text()}`); continue }
  const body = await res.json()
  if (!Array.isArray(body) || body.length === 0) {
    failed++
    console.log(`  PATCH MATCHED 0 ROWS ${r.guard_code} (id=${r.id}) — row changed since the read; re-run to reconcile`)
    continue
  }
  patched++
  // The trigger's employee_canonical_full_name must land exactly where
  // buildFullName predicted. A difference means the TS and SQL builders have
  // diverged — that is the bug to chase, not this row.
  if (body[0].full_name !== expect) mismatch.push({ code: r.guard_code, expect, got: body[0].full_name })
}

console.log(`\npatched ${patched}/${planA.length + planB.length} | PATCH failures ${failed} | trigger disagreed with prediction ${mismatch.length}`)
for (const m of mismatch) console.log(`   MISMATCH ${m.code}: expected ${JSON.stringify(m.expect)}, trigger wrote ${JSON.stringify(m.got)}`)
console.log(`skipped ${skipped.length}`)
process.exit(mismatch.length || failed || skipped.length ? 3 : 0)
