#!/usr/bin/env node
// Static guard: new migrations must not (re-)create a plain view without
// `security_invoker = true`.
//
// `CREATE OR REPLACE VIEW` RESETS any reloption the statement doesn't restate.
// That is how the 20260601130000 advisor hardening was silently undone: the
// June soft-delete migrations (20260622130001, 20260623120001, 20260623170000)
// replaced v_uir_shortfall_daily / v_uir_deviations / v_inspection_deviations /
// v_user_last_activity to add `deleted_at` filters, dropped the invoker flag as
// a side effect, and two of them re-granted anon — reopening definer-semantics
// views (RLS bypass) with an unauthenticated REST read path. Nothing caught it
// for six weeks because only the security advisor reads that state.
//
// This guard fails when a migration stamped on/after BASELINE contains a
// `CREATE [OR REPLACE] VIEW` whose options (the text between the view name and
// its `AS` body) do not include `security_invoker`. Materialized views are
// skipped — they can't take the option (revoke anon on those by hand instead).
// Older migrations are grandfathered: they already ran on prod and the ones
// fixed by 20260807130000 must keep replaying byte-identical.
//
// When this fires, restate the option (and the grants, which a replace also
// leaves at whatever an earlier migration granted — including anon):
//   CREATE OR REPLACE VIEW public.v_x WITH (security_invoker = true) AS ...;
//   REVOKE ALL ON public.v_x FROM anon;
//   GRANT SELECT ON public.v_x TO authenticated, service_role;
// A same-file `ALTER VIEW v_x SET (security_invoker = true)` (the 20260601130000
// house pattern) also satisfies the guard, but only when it is the LAST mention of
// security_invoker for that view in file order: a later `= false` or `RESET` undoes it.
//
// Grep-grade by design (mirrors check-migration-versions.mjs): pure text
// scanning, no DB. Usage: node scripts/check-view-invoker.mjs

import fs from 'node:fs'
import path from 'node:path'
import { analyzeMigrationSql } from './lib/view-invoker-matchers.mjs'

const DIR = path.join(process.cwd(), 'supabase', 'migrations')

// First stamp the rule applies to — the migration that re-fixed the four
// regressed views. Everything earlier is history that must replay as-is.
const BASELINE = '20260807130000'

const problems = []

const files = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()

for (const file of files) {
  const m = /^([0-9]{14})_/.exec(file)
  if (!m || m[1] < BASELINE) continue

  const sql = fs.readFileSync(path.join(DIR, file), 'utf8')

  for (const { ok, reason } of analyzeMigrationSql(sql)) {
    if (!ok) problems.push(`${file}: ${reason}`)
  }
}

// Hand-run rollback scripts that re-create a view are not migrations, but they run against production exactly like one: same rule.
// A listed file that goes missing fails the check, so this list cannot rot silently.
const HAND_RUN_SCRIPTS = [
  'docs/runbooks/2026-10-30-stats-import-days-rollback.sql',
  // Re-creates v_overdue_movements through EXECUTE (a pasted snapshot): the scan reads that literal and is satisfied by the
  // ALTER VIEW … SET (security_invoker = true) on the next line; its section 7 postcondition re-checks reloptions at run time.
  'docs/runbooks/2026-11-05-stats-import-returns-rollback.sql',
]
for (const rel of HAND_RUN_SCRIPTS) {
  const abs = path.join(process.cwd(), rel)
  if (!fs.existsSync(abs)) {
    problems.push(`${rel}: listed in HAND_RUN_SCRIPTS but missing`)
    continue
  }
  for (const { ok, reason } of analyzeMigrationSql(fs.readFileSync(abs, 'utf8'))) {
    if (!ok) problems.push(`${rel}: ${reason}`)
  }
}

if (problems.length > 0) {
  console.error('check-view-invoker: FAIL\n')
  for (const p of problems) console.error(`  • ${p}`)
  console.error(
    `\n${problems.length} problem(s). See scripts/check-view-invoker.mjs header for the fix pattern.`,
  )
  process.exit(1)
}

console.log('check-view-invoker: OK')
