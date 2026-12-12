// scripts/close-stale-leave-returns.mjs
//
// Files closing Assignment-Order returns for guards stored on_duty who still
// have an OPEN overdue leave (v_overdue_movements) — the drift the biweekly
// roster reseed cannot fix itself. Calls the service-role-only RPC
// close_stale_leave_returns (migration 20260709170000).
//
//   node scripts/close-stale-leave-returns.mjs            # DRY RUN (default)
//   node scripts/close-stale-leave-returns.mjs --apply    # write closing rows
//
// Idempotent: a second --apply run finds 0 candidates. Also runs
// automatically as the final step of the chunked reseed runner.
// Spec: docs/superpowers/specs/2026-07-09-stale-leave-autoclose-design.md

import { readFileSync } from 'node:fs'

const APPLY = process.argv.includes('--apply')

const env = Object.fromEntries(
  readFileSync('.env.local', 'utf8')
    .split('\n').filter((l) => l.includes('=')).map((l) => {
      const i = l.indexOf('=')
      return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')]
    }),
)
const URL = env.NEXT_PUBLIC_SUPABASE_URL
const KEY = env.SUPABASE_SERVICE_ROLE_KEY
if (!URL || !KEY) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in .env.local')
  process.exit(1)
}

const res = await fetch(`${URL}/rest/v1/rpc/close_stale_leave_returns`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    apikey: KEY,
    Authorization: `Bearer ${KEY}`,
  },
  body: JSON.stringify({ p_dry_run: !APPLY }),
})
if (!res.ok) {
  console.error(`RPC HTTP ${res.status}: ${await res.text()}`)
  process.exit(1)
}
const report = await res.json()

const mode = report.dry_run ? 'DRY RUN' : 'APPLY (LIVE)'
console.log(`[${mode}] close_stale_leave_returns`)
console.log(`\n=== WOULD CLOSE / CLOSED: ${report.closed_count} ===`)
for (const c of report.closed ?? []) {
  const types = (c.leave_types ?? []).join(', ')
  console.log(
    `  ${String(c.name ?? c.guard_id).padEnd(34)} ${String(c.detachment ?? '?').padEnd(28)} ` +
    `${types} · due back ${c.due_back}` +
    (c.movement_id ? ` · filed ${c.movement_id}` : ''),
  )
}
console.log(`\n=== SKIPPED (needs manual review): ${report.skipped_needs_review_count} ===`)
for (const s of report.skipped_needs_review ?? []) {
  console.log(
    `  ${String(s.name ?? s.guard_id).padEnd(34)} status=${s.status} ` +
    `${String(s.detachment ?? '?')} · due back ${s.due_back}`,
  )
}
if (report.dry_run) console.log('\nDRY RUN only — no rows written. Re-run with --apply to file the returns.')
