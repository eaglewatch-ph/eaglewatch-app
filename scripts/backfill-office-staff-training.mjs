#!/usr/bin/env node
/**
 * One-shot, idempotent backfill: give every admin / department-manager account a
 * training profile and enrol it in every active curriculum.
 *
 * WHY THIS EXISTS
 * ---------------
 * Admins hold no operational `employees` row, and the whole training pipeline
 * keys identity on one. That record is provisioned lazily, and until the change
 * that ships with this script it was created ONLY when the admin personally
 * opened "My Training". On 2026-08-17 that left 7 of 11 admin/manager accounts
 * (both department managers among them) with no training profile at all — the
 * EWI Supervisor track was published and targeted, and they simply could not be
 * enrolled in it because nobody had clicked the sidebar link.
 *
 * `syncMyEnrollments` now provisions on any dashboard load, so this is only
 * about immediacy: it makes the roster true today instead of on each person's
 * next sign-in. Safe to re-run; it converges and reports what it changed.
 *
 * The INSERT payload and the position title are the app's own
 * (`buildOfficeStaffInsert` / `positionForRoles` in lib/training/office-staff-pure.ts),
 * imported through scripts/alias-hook.mjs — not a mirror. Race-safe via the partial unique index on (user_id) where
 * employee_type='office'.
 *
 * Run AFTER the code deploy (a repair before the deploy is undone by the next
 * page load using old code). From a worktree with node_modules + .env.local:
 *   node scripts/backfill-office-staff-training.mjs            # dry run (default)
 *   node scripts/backfill-office-staff-training.mjs --apply    # write
 */
import fs from 'node:fs'
import { register } from 'node:module'
import { createClient } from '@supabase/supabase-js'

register('./alias-hook.mjs', import.meta.url)
const { buildOfficeStaffInsert, positionForRoles } = await import('@/lib/training/office-staff-pure')

const APPLY = process.argv.includes('--apply')

const env = Object.fromEntries(
  fs.readFileSync('.env.local', 'utf8').split('\n')
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')] }),
)
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
})

const ADMIN_ROLES = ['admin', 'super_admin', 'department_manager']

const { data: profiles, error: pErr } = await db
  .from('profiles').select('id, full_name, email, roles, status')
  .overlaps('roles', ADMIN_ROLES)
if (pErr) { console.error('profiles read failed:', pErr.message); process.exit(1) }

// Skip non-active profiles. A `pending` row is an account that was never taken
// up (e.g. a shared ops mailbox) — provisioning it would put a person-shaped
// record on the roster for somebody who cannot sign in.
const active = profiles.filter((p) => p.status === 'active')
const skippedInactive = profiles.filter((p) => p.status !== 'active')

const { data: curricula, error: cErr } = await db
  .from('training_curricula').select('id, key').eq('active', true)
if (cErr) { console.error('curricula read failed:', cErr.message); process.exit(1) }
const curriculumIds = curricula.map((c) => c.id)

// Resolve the employee each profile is already linked to (user_id OR linked_user_ids).
const { data: linked, error: eErr } = await db
  .from('employees').select('id, user_id, linked_user_ids, full_name, employee_type, status')
  .or(active.map((p) => `user_id.eq.${p.id}`).join(','))
if (eErr) { console.error('employees read failed:', eErr.message); process.exit(1) }
const empByUser = new Map((linked ?? []).map((e) => [e.user_id, e]))

const plan = { provision: [], enroll: [], alreadyOk: [] }

for (const p of active) {
  let emp = empByUser.get(p.id)
  if (!emp) plan.provision.push(p)
  const { data: rows } = emp
    ? await db.from('training_enrollments').select('curriculum_id').eq('employee_id', emp.id)
    : { data: [] }
  const have = new Set((rows ?? []).map((r) => r.curriculum_id))
  const missing = curriculumIds.filter((id) => !have.has(id))
  if (missing.length) plan.enroll.push({ profile: p, employeeId: emp?.id ?? null, missing })
  else if (emp) plan.alreadyOk.push(p)
}

console.log(`\n${APPLY ? 'APPLYING' : 'DRY RUN'} — ${active.length} active admin/manager accounts, ${curriculumIds.length} active curricula`)
if (skippedInactive.length) {
  console.log(`\nskipped (profile not active): ${skippedInactive.map((p) => `${p.full_name} [${p.status}]`).join(', ')}`)
}
console.log(`\nneed a training profile (${plan.provision.length}):`)
for (const p of plan.provision) console.log(`  - ${p.full_name} → ${positionForRoles(p.roles)}`)
console.log(`\nneed enrolments (${plan.enroll.length}):`)
for (const e of plan.enroll) console.log(`  - ${e.profile.full_name}: +${e.missing.length} track(s)`)
console.log(`\nalready complete: ${plan.alreadyOk.length}`)

if (!APPLY) { console.log('\nRe-run with --apply to write.'); process.exit(0) }

let provisioned = 0, enrolled = 0
for (const p of plan.provision) {
  const payload = buildOfficeStaffInsert(p.id, p)
  const { data, error } = await db.from('employees').insert(payload).select('id').single()
  if (error) {
    // A concurrent portal load may have won the insert — re-resolve rather than fail.
    if (/duplicate key|unique/i.test(error.message)) {
      const { data: found } = await db.from('employees').select('id').eq('user_id', p.id).eq('employee_type', 'office').maybeSingle()
      if (found?.id) { empByUser.set(p.id, found); console.log(`  = ${p.full_name} (already provisioned concurrently)`); continue }
    }
    console.error(`  ! ${p.full_name}: ${error.message}`); continue
  }
  empByUser.set(p.id, { id: data.id })
  provisioned += 1
  console.log(`  + ${p.full_name} → employee ${data.id}`)
}

for (const e of plan.enroll) {
  const employeeId = e.employeeId ?? empByUser.get(e.profile.id)?.id
  if (!employeeId) { console.error(`  ! ${e.profile.full_name}: no employee id`); continue }
  const { error } = await db.from('training_enrollments').upsert(
    e.missing.map((curriculum_id) => ({ employee_id: employeeId, curriculum_id })),
    { onConflict: 'employee_id,curriculum_id', ignoreDuplicates: true },
  )
  if (error) { console.error(`  ! ${e.profile.full_name}: ${error.message}`); continue }
  enrolled += e.missing.length
  console.log(`  + ${e.profile.full_name}: ${e.missing.length} enrolment(s)`)
}

console.log(`\ndone — provisioned ${provisioned} profile(s), added ${enrolled} enrolment(s)`)
