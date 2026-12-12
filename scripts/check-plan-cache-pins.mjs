#!/usr/bin/env node
// Static guard: a `CREATE OR REPLACE FUNCTION` may not drop a function-level
// `SET` that an earlier migration put on a plan-cache-pinned function.
//
// THE DEFECT. Postgres builds a GENERIC plan on the sixth execution of a cached
// statement. In a plpgsql function every filter is a plan parameter, so under a
// generic plan `v_client is null or dd.client_id = v_client` no longer folds
// away, every row estimate collapses to rows=1, and the planner picks nested
// loops re-executed once per row. Measured on production 2026-09-07, `uir_stats`
// called repeatedly on ONE pooled connection:
//
//   1,734 · 1,745 · 1,712 · 1,567 · 1,567 · 16,094 · 11,538 ms
//                                            ^^^^^^ the sixth call
//
// and 2026-09-08 on `ci_stats`, forcing both arms on its real 90-day payload as
// role authenticated: 421 ms custom vs 6,485 ms generic. Nobody had ever seen
// it because the Supabase MCP opens a NEW SESSION per statement, so every
// benchmark anyone had taken only ever saw a custom plan; PostgREST pools
// long-lived connections and prepares statements, so production is the generic
// case from the sixth page load on.
//
// The fix is `SET plan_cache_mode = 'force_custom_plan'` on the function.
//
// 🚨 WHY A STATIC GUARD. That fix is FRAGILE IN A WAY NOTHING ELSE IN THIS REPO
// IS. `CREATE OR REPLACE FUNCTION … SET search_path = public` replaces the whole
// proconfig array — it does not merge — so ANY later migration that restates the
// body, for any reason at all, silently drops the pin. Proven on prod inside a
// rolled-back transaction:
//
//   after create   proconfig = {search_path=public}
//   after alter    proconfig = {search_path=public,plan_cache_mode=force_custom_plan}
//   after replace  proconfig = {search_path=public}          <-- pin gone
//
// There is no error and no failure. The page just goes back to taking sixteen
// seconds on every sixth request, weeks later, on production only — the single
// hardest class of regression to notice. This is the same shape as the
// `security_invoker` flag a `CREATE OR REPLACE VIEW` resets, which is what
// check-view-invoker.mjs exists for, and it cost four views their RLS in June.
//
// THE RULE IS A REPLAY, NOT A LIST. The scan set is derived from the migration
// text: a function pinned tomorrow is protected the day it lands, and there is
// no BASELINE stamp or allowlist to fall stale. Migrations older than the first
// pin are grandfathered for free, because at the time they ran there was
// nothing to drop. `search_path` is covered as well as `plan_cache_mode`: it
// lives in the same array and is lost to the same replace.
//
// The anti-blindness control is KNOWN_CLIFF_FUNCTIONS in the matcher module —
// the functions the cliff was actually measured on. Every one of them that this
// branch's migrations mention at all must come back out of the derivation, or
// this guard fails saying it has gone blind. Without that, a matcher that stops
// seeing `SET plan_cache_mode` derives an empty family and prints a clean run
// over every migration in the repo.
//
// WHAT THIS GUARD CANNOT DO. It reads migration TEXT, so it only proves the
// REPOSITORY is right. It cannot prove production is: `ci_stats` was applied out
// of band and ran unpinned for days with the correct migration sitting in the
// repo. The live half of the invariant is asserted inside
// 20260907230000_uir_stats_force_custom_plan.sql (and its ci_stats sibling),
// whose DO block reads pg_proc.proconfig and RAISEs — and CI's "Replay from
// zero" job executes it against a real Postgres.
//
// Grep-grade by design, mirroring check-new-table-grants.mjs: pure text
// scanning, no DB. Usage: node scripts/check-plan-cache-pins.mjs

import fs from 'node:fs'
import path from 'node:path'
import { analyzeMigrations, KNOWN_CLIFF_FUNCTIONS, PIN_OPTION } from './lib/plan-cache-matchers.mjs'

const DIR = path.join(process.cwd(), 'supabase', 'migrations')

const names = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()

// An empty scan set is the failure this whole family of guards shares: it
// prints the same "OK" a real run does. Refuse to be green on nothing.
if (names.length === 0) {
  console.error('\nplan-cache pin guard: found no migrations under %s — refusing to report OK.\n', DIR)
  process.exit(1)
}

const files = names.map((file) => ({ file, sql: fs.readFileSync(path.join(DIR, file), 'utf8') }))

const { problems, pinned, creates } = analyzeMigrations(files)

if (problems.length > 0) {
  console.error('\nplan-cache pin guard: %d problem(s)\n', problems.length)
  for (const p of problems) {
    const where = p.line > 0 ? `${p.file}:${p.line}` : p.file
    console.error('  - %s: %s\n', where, p.reason)
  }
  console.error(
    'A function-level SET is not sticky. `CREATE OR REPLACE FUNCTION` replaces the\n' +
      'whole proconfig array, so every restatement of a pinned body has to carry the\n' +
      'clause forward. Losing plan_cache_mode does not fail — it gets ~15x slower on\n' +
      'the sixth call of a pooled connection, in production only.\n',
  )
  process.exit(1)
}

console.log(
  'plan-cache pin guard: OK (%d migration file(s), %d function definition(s), %d pinned: %s)',
  files.length,
  creates,
  pinned.length,
  pinned.length > 0 ? pinned.join(', ') : 'none',
)

// A branch that mentions none of the measured functions is a legitimate state —
// `ci_stats` does not exist on main — but say so out loud rather than letting a
// silent zero look like coverage.
const unseen = KNOWN_CLIFF_FUNCTIONS.filter((fn) => !pinned.includes(fn))
if (unseen.length > 0) {
  console.log(
    '  (not present on this branch, so not checked for %s: %s)',
    PIN_OPTION,
    unseen.join(', '),
  )
}
