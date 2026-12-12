#!/usr/bin/env node
// scripts/check-rls-active-gate.mjs — `npm run lint:rls-active-gate`
//
// The active-account ratchet (issue #2120; follow-up to the inactive-admin sweep #2116, the fourth sweep for the same class). A database
// ROLE GATE must also require an ACTIVE account (profiles.status = 'active'), or a deactivated / pending account that still holds a role
// passes it. This fails when a role gate has no active check, in either place it can live:
//   • POLICIES  — docs/rls/policies.snapshot.json (the deparsed replay catalog), USING and WITH CHECK judged separately;
//   • FUNCTIONS — the latest definition of every public function in supabase/migrations (replay order; a later CREATE OR REPLACE wins,
//                 a DROP removes it). This is a repo scan, not a catalog snapshot: it is always current, so it cannot go stale the way a
//                 committed function snapshot would without its own drift check. Functions built inside DO bodies / EXECUTE strings are not seen.
// What counts as a gate and as an active check: scripts/lib/rls-active-gate-matchers.mjs (header). has_admin_tier_role(text[]) is pure and
// does NOT count as an active check.
// Hits that predate the lint are grandfathered in docs/rls/active-gate-baseline.json (it may only SHRINK):
//   • a hit the baseline does not list           -> fail (fix it; a new function may opt out with `-- active-gate-ok: <fn> — <why>`)
//   • a baseline entry that is no longer a hit    -> fail (delete it from the baseline in the same PR; the ratchet only turns one way)
//   node scripts/check-rls-active-gate.mjs [--dir <migrations>] [--snapshot <file>] [--baseline <file>]
//   node scripts/check-rls-active-gate.mjs --write-baseline [--init]   rewrite the baseline from today's hits; refuses to ADD entries
//                                                                      to an existing baseline (--init only when none exists)
import fs from 'node:fs'
import path from 'node:path'
import {
  newFunctionIndex, indexMigration, closeSets, policyHits, functionHits, ratchet, parseActiveGateOptOuts,
  policyKey, functionKey, functionBaselineKey, sortPolicyHits, sortFunctionHits,
} from './lib/rls-active-gate-matchers.mjs'

const BASELINE_ABOUT = 'Grandfathered role-gate hits: legacy gates with no active-account check (profiles.status = \'active\' / is_active_user() / an active-aware helper), trigger functions that are not caller gates, and functions that do refuse inactive accounts in a form the matcher cannot read. '
  + 'This file may only SHRINK: a new gate must carry the active check; the lint fails on a hit not listed here and on an entry that is no longer a hit. '
  + 'Policy identity = schema, table, name, cmd, part (using | check); function identity = public.name/arity pinned to the migration file holding its reviewed definition (a later re-creation of the function is a new hit). '
  + 'Remove an entry in the PR that fixes it. Regenerate (shrink only): node scripts/check-rls-active-gate.mjs --write-baseline.'

// Blindness floors: a read that sees far less than the repo holds must fail loudly instead of reporting "no hits".
const POLICY_FLOOR = 300
const FUNCTION_FLOOR = 300

function arg(name, fallback) {
  const i = process.argv.indexOf(name)
  if (i === -1) return fallback
  if (!process.argv[i + 1] || process.argv[i + 1].startsWith('--')) { console.error(`check-rls-active-gate: ${name} needs a value`); process.exit(2) }
  return process.argv[i + 1]
}
const has = (f) => process.argv.includes(f)

const DIR = arg('--dir', path.join(process.cwd(), 'supabase', 'migrations'))
const SNAPSHOT = arg('--snapshot', path.join(process.cwd(), 'docs', 'rls', 'policies.snapshot.json'))
const BASELINE = arg('--baseline', path.join(process.cwd(), 'docs', 'rls', 'active-gate-baseline.json'))

const problems = []
const index = newFunctionIndex()
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
for (const file of files) {
  const sql = fs.readFileSync(path.join(DIR, file), 'utf8')
  for (const p of parseActiveGateOptOuts(sql).problems) problems.push(`${file}: ${p}`)
  indexMigration(index, file, sql)
}
const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'))
if (snapshot.policies.length < POLICY_FLOOR) problems.push(`policy snapshot looks blind (${snapshot.policies.length} policies, floor ${POLICY_FLOOR})`)
if (index.size < FUNCTION_FLOOR) problems.push(`function index looks blind (${index.size} functions, floor ${FUNCTION_FLOOR})`)

const sets = closeSets(index)
for (const helper of ['is_admin_tier', 'is_admin_or_supervisor', 'is_sa_supervisor_or_admin', 'is_admin']) {
  if (!sets.active.has(helper)) problems.push(`helper ${helper}() is not recognised as active-aware: the classifier or the function index is blind (the helpers carry status = 'active')`)
}
if (sets.active.has('has_admin_tier_role')) problems.push('has_admin_tier_role() is recognised as active-aware: it is pure (no profiles read) and must not count')

const pHits = sortPolicyHits(policyHits(snapshot.policies, sets))
const fHits = sortFunctionHits(functionHits(index, sets))

if (has('--write-baseline')) {
  if (problems.length) { console.error(`check-rls-active-gate: refusing to write the baseline from a blind read:\n${problems.map((p) => `  • ${p}`).join('\n')}`); process.exit(1) }
  let old = null
  try { old = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (old) {
    const grew = [
      ...ratchet(pHits, old.policies, policyKey).added.map(policyKey),
      ...ratchet(fHits, old.functions, functionBaselineKey).added.map(functionBaselineKey),
    ]
    if (grew.length) { console.error(`check-rls-active-gate: the baseline may only shrink; refusing to add ${grew.length} entr${grew.length === 1 ? 'y' : 'ies'}:\n${grew.map((g) => `  • ${g}`).join('\n')}`); process.exit(1) }
  } else if (!has('--init')) {
    console.error(`check-rls-active-gate: no baseline at ${BASELINE}; pass --init to create it`)
    process.exit(2)
  }
  fs.writeFileSync(BASELINE, JSON.stringify({ about: BASELINE_ABOUT, policies: pHits, functions: fHits }, null, 2) + '\n')
  console.log(`check-rls-active-gate: wrote ${pHits.length} policy and ${fHits.length} function entries`)
  process.exit(0)
}

const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))
const bp = baseline.policies ?? []
const bf = baseline.functions ?? []
// The baseline file itself must stay sorted (a reviewable, mergeable diff) and free of duplicates.
for (const [label, list, keyOf, sorter] of [['policies', bp, policyKey, sortPolicyHits], ['functions', bf, functionKey, sortFunctionHits]]) {
  if (new Set(list.map(keyOf)).size !== list.length) problems.push(`baseline ${label} has duplicate entries`)
  if (sorter(list).map(keyOf).join('\n') !== list.map(keyOf).join('\n')) problems.push(`baseline ${label} is not sorted (regenerate with --write-baseline)`)
}
const pr = ratchet(pHits, bp, policyKey)
const fr = ratchet(fHits, bf, functionBaselineKey)
for (const h of pr.added) problems.push(`policy "${h.name}" on ${h.schema}.${h.table} (${h.cmd}) ${h.part.toUpperCase()} is a role gate with no active-account check: wrap it as (SELECT public.is_active_user()) AND (...) or gate on (SELECT public.is_admin_tier())`)
for (const h of fr.added) problems.push(`function public.${h.name}/${h.arity} gates on roles with no active-account check (latest definition: ${h.file}; a baseline entry covers only the migration it names): require profiles.status = 'active', call is_active_user(), or use is_admin_tier(); an explicit-actor helper may opt out with "-- active-gate-ok: ${h.name} — <why>"`)
for (const h of pr.stale) problems.push(`baseline policy ${h.schema}.${h.table} | ${h.name} (${h.cmd}) ${h.part} is no longer a hit: delete it from docs/rls/active-gate-baseline.json (the baseline may only shrink)`)
for (const h of fr.stale) problems.push(`baseline function public.${h.name}/${h.arity} is no longer a hit in ${h.file} (fixed, renamed, dropped or re-created in a later migration): delete it from docs/rls/active-gate-baseline.json (the baseline may only shrink)`)

if (problems.length > 0) {
  console.error('check-rls-active-gate: FAIL\n')
  for (const p of problems) console.error(`  • ${p}`)
  console.error(`\n${problems.length} problem(s). A role gate must also require an active account; see docs/rls/README.md ("Active-account gate lint").`)
  process.exit(1)
}
console.log(`check-rls-active-gate: OK (${snapshot.policies.length} policies, ${index.size} functions; baseline ${bp.length} policy + ${bf.length} function entries)`)
