#!/usr/bin/env node
// Static guard: a migration that CREATEs a table or sequence in `public` must
// decide, in that same file, who may reach it.
//
// Until 20260907140000 it never had to. Schema `public` carried ALTER DEFAULT
// PRIVILEGES rules granting anon and authenticated `arwdDxtm` on every new
// table and `rwU` on every new sequence, so a `CREATE TABLE` with no GRANT was
// still fully reachable through PostgREST — with only RLS behind it, and wide
// open in the window before the policies were added. That migration revoked
// those defaults. For tables this really does produce a born-closed object:
// unlike a function, `acldefault('r', owner)` grants PUBLIC nothing, so the
// default ACL was the only source of anon/authenticated access.
//
// So from that stamp on, a new table with no GRANT is invisible to the client
// SDK. It fails loudly (42501) rather than silently, which is the right
// direction — but it fails at RUNTIME, after the merge. This guard moves that
// to PR time.
//
// This rule is owed even if the revoke were reverted: Supabase applies the same
// default to existing projects on 2026-10-30, at which point every new-table
// migration needs explicit GRANTs regardless of what we do.
//
// THE RULE DOES NOT DICTATE THE ANSWER. A table that should be unreachable by
// clients — a snapshot or scratch table, like the four locked by
// 20260907101000 — is a perfectly good outcome. What is not acceptable is a
// migration that never says. Opt out in place, with a mandatory reason:
//
//     -- table-grant-ok: <object> — <why>
//
// Migrations older than BASELINE are grandfathered: they already ran on prod
// and must keep replaying byte-identical.
//
// WHAT THIS GUARD CANNOT DO, and why the invariant is asserted twice. It reads
// migration TEXT, so it only proves the repository is right. It could not catch
// a migration that is correct here and never applied on production — the exact
// shape of 20260601140000, which revokes EXECUTE on 40 functions, is correct in
// this repo, and simply never ran. The live half of the invariant is asserted
// inside 20260907140000's own verification block, which CI's "Replay from zero"
// job executes against a real Postgres.
//
// Grep-grade by design, mirroring check-definer-function-grants.mjs: pure text
// scanning, no DB. Usage: node scripts/check-new-table-grants.mjs

import fs from 'node:fs'
import path from 'node:path'
import { analyzeMigrationSql } from './lib/table-grant-matchers.mjs'

const DIR = path.join(process.cwd(), 'supabase', 'migrations')

// First stamp the rule applies to — the migration that revoked the default
// privileges. Everything earlier ran under the permissive default and must
// replay as-is.
const BASELINE = '20260907140000'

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
  console.error('\nnew-table GRANT guard: %d problem(s)\n', problems.length)
  for (const p of problems) console.error('  - %s\n', p)
  console.error(
    'Since 20260907140000 (and unconditionally from 2026-10-30, when Supabase\n' +
      'applies the same default), a new table in `public` is born unreachable by\n' +
      'anon and authenticated. State the intent in the migration that creates it.\n',
  )
  process.exit(1)
}

console.log('new-table GRANT guard: OK (%d migration file(s) at or after %s)', files.filter((f) => /^([0-9]{14})_/.test(f) && f.slice(0, 14) >= BASELINE).length, BASELINE)
