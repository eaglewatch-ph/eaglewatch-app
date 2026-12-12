// Backfill first/middle/last/suffix for the 50 new inserts from the 2026-06-17
// reseed, using the app's vetted parseFullName (inverse of the canonical
// full_name trigger). Applies via REST PATCH (service role) so the BEFORE
// trigger trg_employees_sync_full_name recomputes full_name from the parts.
// Then verifies no full_name changed (parseFullName round-trips the canonical
// "Last, First M. [Suffix]" format).
import { readFileSync } from 'node:fs'

const FOUND = '/Users/jamila/Claude/eaglewatch/.worktrees/foundation'
const { parseFullName } = await import(`${FOUND}/lib/employees.ts`)

const env = Object.fromEntries(
  readFileSync('/Users/jamila/Claude/eaglewatch/.worktrees/roster-reseed/.env.local', 'utf8')
    .split('\n').filter(l => l.includes('=')).map(l => {
      const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')]
    })
)
const URL = env.NEXT_PUBLIC_SUPABASE_URL
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }

const rows = await (await fetch(
  `${URL}/rest/v1/employees?employee_type=eq.guard&first_name=is.null&select=id,guard_code,full_name`,
  { headers: H }
)).json()
console.log(`fetched ${rows.length} insert rows with null name-parts`)

let changedFullName = 0, patched = 0
const drift = []
for (const r of rows) {
  const p = parseFullName(r.full_name)
  const res = await fetch(`${URL}/rest/v1/employees?id=eq.${r.id}`, {
    method: 'PATCH',
    headers: { ...H, Prefer: 'return=representation' },
    body: JSON.stringify({
      first_name: p.first_name, middle_name: p.middle_name,
      last_name: p.last_name, suffix: p.suffix,
    }),
  })
  if (!res.ok) { console.log(`  PATCH FAIL ${r.guard_code}: ${res.status} ${await res.text()}`); continue }
  patched++
  const [after] = await res.json()
  if (after.full_name !== r.full_name) {
    changedFullName++
    drift.push({ code: r.guard_code, before: r.full_name, after: after.full_name, parts: p })
  }
}
console.log(`patched ${patched}/${rows.length}; full_name DRIFTED on ${changedFullName}`)
for (const d of drift) console.log(`   DRIFT ${d.code}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}  parts=${JSON.stringify(d.parts)}`)
