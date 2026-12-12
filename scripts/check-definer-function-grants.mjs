#!/usr/bin/env node
// Static guard: a new SECURITY DEFINER function must lock its own EXECUTE
// privilege in the migration that creates it.
//
// A SECURITY DEFINER function bypasses RLS. Postgres hardwires
// `PUBLIC=EXECUTE` onto every new function — `acldefault('f', owner)` is
// `{owner=X, =X}` and `get_user_default_acl()` merges the pg_default_acl rows
// onto that ADD-only, so no default-privileges setting can take it away. (This
// database also GRANTed `anon` and `authenticated` explicitly until
// 20260907130000 removed that.) The safe state is therefore NOT the default: a
// migration that only adds a service_role grant still ships the function
// callable by the anon key that lives in the browser bundle.
//
// That is not hypothetical. 20260717170100_augmentation_rpcs.sql created the
// four augmentation RPCs that way, and for two months anyone who opened the app
// and read the page source could have approved any pending augmentation report
// — writing a row into the authorized-headcount ledger a client is billed
// against. PR #1043 closed those four; 20260907100000 closed 29 more found by
// the same sweep. This guard stops the next one being written.
//
// The rule: a migration stamped on/after BASELINE fails if it contains a
// `CREATE [OR REPLACE] FUNCTION` marked SECURITY DEFINER and does not, in the
// same file, REVOKE EXECUTE on that function FROM PUBLIC. PUBLIC specifically —
// revoking from anon or authenticated alone closes nothing, because both still
// reach the function through the hardwired PUBLIC grant. Older migrations are
// grandfathered — they already ran
// on prod and must keep replaying byte-identical.
//
// OPT-OUT, in place and per function, matching `-- replay-ok:` and
// `// authz-ok:` (no central allowlist to fall out of date):
//
//     -- definer-grant-ok: <function> — <why>
//
// The reason is mandatory. Its one legitimate use is a migration that only does
// CREATE OR REPLACE on a function an earlier migration already locked: a replace
// PRESERVES privileges, a DROP + CREATE resets them, and the text cannot tell
// those apart. Never use it for a genuinely new function or a DROP + CREATE.
//
// Trigger and event-trigger functions are exempt. Postgres refuses a direct
// call to one regardless of privilege ("0A000: trigger functions can only be
// called as triggers", raised even for the owner), so an EXECUTE grant on one
// exposes nothing. See the matchers module header for the verification.
//
// WHAT THIS GUARD DOES NOT DO — and the reason the drift check exists.
// It reads migration TEXT, so it can only prove the repository is right. It
// would NOT have caught the biggest finding of the September audit:
// 20260601140000_advisor_function_hardening.sql revokes EXECUTE on 40
// functions, is entirely correct in this repo, and simply never took effect on
// production, where 37 of the 40 are still open today. A merged permission
// migration is not an applied one. `npm run audit:definer-drift` reads
// production's real catalog and is the half that can see that.
//
// Grep-grade by design (mirrors check-view-invoker.mjs): pure text scanning, no
// DB. Usage: node scripts/check-definer-function-grants.mjs

import fs from 'node:fs'
import path from 'node:path'
import { analyzeMigrationSql } from './lib/definer-grant-matchers.mjs'

const DIR = path.join(process.cwd(), 'supabase', 'migrations')

// First stamp the rule applies to — the migration that closed the 29 functions
// the September audit found. Everything earlier is history that must replay
// as-is; the backlog it left behind is the drift check's job, not this one's.
const BASELINE = '20260907100000'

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

if (problems.length > 0) {
  console.error('check-definer-function-grants: FAIL\n')
  for (const p of problems) console.error(`  • ${p}`)
  console.error(
    `\n${problems.length} problem(s). See scripts/check-definer-function-grants.mjs header for the fix pattern.`,
  )
  process.exit(1)
}

console.log('check-definer-function-grants: OK')
