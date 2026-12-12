#!/usr/bin/env node
// scripts/snapshot-policies.mjs — the whole-catalog policy snapshot (docs/rls/README.md).
//
//   npm run snapshot:policies            write docs/rls/policies.snapshot.json from the local replay
//   npm run verify:policy-snapshot       CI replay: fail if the replay differs from the committed file
//   npm run audit:policy-drift           weekly: PROD vs the file, minus docs/rls/policies.prod-only.json
//   node scripts/snapshot-policies.mjs --check --from-json=<file>   prod read saved from execute_sql
//                                        (file: {"policies": <rows of --print-sql>})
//   node scripts/snapshot-policies.mjs --print-sql
// --docker[=container] picks the local stack (pass the name when several supabase_db_* run).
// Self-test (local replay only): in a rolled-back transaction, alter one policy and add a stray; the
// diff must report both. Census floor: at least CENSUS_FLOOR policies, or the read was blind.
import { readFileSync, writeFileSync } from 'node:fs'
import { connectionFromArgv, queryJson } from './lib/catalog-query.mjs'
import { SNAPSHOT_SQL, CENSUS_FLOOR, serializeSnapshot, parseSnapshot, diffPolicies, formatDiff, applyKnownDrift } from './lib/policy-snapshot.mjs'

const SNAPSHOT = 'docs/rls/policies.snapshot.json'
const KNOWN = 'docs/rls/policies.prod-only.json'
const argv = process.argv.slice(2)
const has = (f) => argv.includes(f)

if (has('--print-sql')) { console.log(SNAPSHOT_SQL); process.exit(0) }
const conn = connectionFromArgv(argv)
if (conn.kind === 'none') {
  if (has('--skip-without-url')) { console.log('snapshot-policies: SKIPPED (no DATABASE_URL)'); process.exit(0) }
  console.error('snapshot-policies: pass --docker[=name], --prod with DATABASE_URL, or --from-json=<file>')
  process.exit(2)
}
const isLocal = conn.kind === 'docker'
const read = (setup = '') => queryJson(conn, SNAPSHOT_SQL, { setup, key: 'policies' })
const policies = read()
if (policies.length < CENSUS_FLOOR) {
  console.error(`snapshot-policies: census saw ${policies.length} policies (< ${CENSUS_FLOOR}); the read is blind, nothing was verified`)
  process.exit(1)
}

if (has('--write')) {
  if (!isLocal) { console.error('snapshot-policies: --write only from a local replay (--docker)'); process.exit(2) }
  writeFileSync(SNAPSHOT, serializeSnapshot(policies))
  console.log(`snapshot-policies: wrote ${policies.length} policies to ${SNAPSHOT}`)
  process.exit(0)
}

const committed = parseSnapshot(readFileSync(SNAPSHOT, 'utf8'))
let failed = false

if (isLocal && !has('--no-self-test')) {
  // A victim whose USING is already `false` would make the ALTER a no-op and the self-test false-red.
  const victim = policies.find((p) => p.cmd === 'SELECT' && p.schema === 'public' && p.using !== null && p.using.trim() !== 'false')
  if (!victim) {
    console.error('snapshot-policies: SELF-TEST FAILED (no public SELECT policy with a non-false USING to alter)')
    process.exit(1)
  }
  const q = (s) => s.replace(/"/g, '""')
  const setup = `ALTER POLICY "${q(victim.name)}" ON public."${q(victim.table)}" USING (false);
CREATE POLICY zz_snapshot_selftest ON public."${q(victim.table)}" FOR SELECT USING (false);`
  const d = diffPolicies(policies, read(setup))
  if (d.changed.length !== 1 || d.added.length !== 1 || d.removed.length !== 0) {
    console.error(`snapshot-policies: SELF-TEST FAILED (expected 1 changed + 1 added, got ${d.changed.length} + ${d.added.length} + ${d.removed.length} removed)`)
    failed = true
  }
}

const diff = diffPolicies(committed, policies)
if (isLocal) {
  if (diff.added.length + diff.removed.length + diff.changed.length > 0) {
    console.error(`snapshot-policies: the replayed catalog differs from ${SNAPSHOT}:\n\n${formatDiff(diff)}\n`)
    console.error('If this PR changes policies on purpose, regenerate and commit:  npm run snapshot:policies')
    console.error('(needs a local stack replayed with this branch: supabase db reset; see docs/rls/README.md)')
    failed = true
  }
} else {
  const { remaining, stale, mismatched } = applyKnownDrift(diff, JSON.parse(readFileSync(KNOWN, 'utf8')).entries, policies, committed)
  for (const m of mismatched) console.error(`snapshot-policies: known-drift entry ${m}`)
  if (remaining.added.length + remaining.removed.length + remaining.changed.length > 0) {
    console.error(`snapshot-policies: PRODUCTION differs from ${SNAPSHOT} beyond ${KNOWN}:\n\n${formatDiff(remaining)}\n`)
    failed = true
  }
  for (const e of stale) {
    console.error(`snapshot-policies: stale entry in ${KNOWN}: ${e.schema}.${e.table}|${e.name} (${e.kind}) no longer differs; remove it`)
    failed = true
  }
}
if (failed) process.exit(1)
console.log(`snapshot-policies: OK (${policies.length} policies match${isLocal ? '' : ', known drift explained'})`)
