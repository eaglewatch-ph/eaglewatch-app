#!/usr/bin/env node
// Checks that the login `catalog_checker` holds exactly what it should (scripts/lib/catalog-checker-invariant.mjs).
//
//   node scripts/check-catalog-checker-role.mjs --docker            # the one supabase_db_* container (CI)
//   node scripts/check-catalog-checker-role.mjs --docker=<container>
//   node scripts/check-catalog-checker-role.mjs --database-url=postgresql://...
//   node scripts/check-catalog-checker-role.mjs --print-sql          # paste at prod
//   node scripts/check-catalog-checker-role.mjs --prod --skip-without-url   # the weekly prod arm (DATABASE_URL)
//
// WHY. The weekly jobs of definer-drift.yml use this login on production. Migration 20270415100200 proves least privilege
// once, at apply time, and only for part of the catalog; a later GRANT typed into the SQL editor is seen by nothing else.
//
// WHERE. The `replay` job of migration-replay.yml (a from-zero replay, so a migration that widens the role is caught on its
// own PR) and the `relation-drift` job of definer-drift.yml. Every read is BEGIN READ ONLY … ROLLBACK over system catalogs.
//
// NO SELF-TEST HERE: nothing in this script writes. The drifts it must report are planted in a throwaway container by
// scripts/sql-arms/20270415100200-catalog-checker-role.mjs, which runs the same query.

import process from 'node:process'
import { connectionFromArgv, queryJson } from './lib/catalog-query.mjs'
import { buildCatalogCheckerSql, censusProblems, WRONG_LOGIN_SQL } from './lib/catalog-checker-invariant.mjs'

const argv = process.argv.slice(2)
if (argv.includes('--print-sql')) { console.log(buildCatalogCheckerSql()); process.exit(0) }

const conn = connectionFromArgv(argv)
if (conn.kind !== 'docker' && conn.kind !== 'url') {
  if (argv.includes('--skip-without-url')) {
    console.log('check-catalog-checker-role: SKIPPED — no DATABASE_URL in the environment. This run verified nothing about production.')
    process.exit(0)
  }
  console.error('check-catalog-checker-role: pass --docker[=container], --database-url=..., or --prod with DATABASE_URL (or --print-sql)')
  process.exit(2)
}

const rows = queryJson(conn, buildCatalogCheckerSql())
// The weekly run must BE that login, or the jobs sharing its secret hold whatever the other login holds.
if (argv.includes('--prod')) rows.push(...queryJson(conn, WRONG_LOGIN_SQL))
const census = rows.find((r) => r.kind === 'census')
if (census) console.log(`check-catalog-checker-role: examined ${census.object}`)
let failed = 0
for (const p of censusProblems(rows)) { console.error(`check-catalog-checker-role: ${p}`); failed += 1 }
const findings = rows.filter((r) => r.kind !== 'census')
if (findings.length) {
  console.error(`\ncatalog_checker does not hold what it should — ${findings.length} finding(s):`)
  for (const f of findings) console.error(`  ${f.kind.padEnd(17)} ${f.object}`)
  failed += 1
}
if (failed) process.exit(1)
console.log('check-catalog-checker-role: ✓ its three functions and no other privilege, membership or ownership the check looks for')
