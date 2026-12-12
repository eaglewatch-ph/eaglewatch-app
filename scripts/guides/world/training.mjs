// scripts/guides/world/training.mjs
//
// What /dashboard/supervisors-portal/training reads (lib/training/dashboard-
// loader.ts → v_training_required_complete): a "Guard Onboarding Track" of five
// published, required modules (two lessons each, no exam, so every lesson is
// exactly 10% and "60% · 3/5 modules" reads straight off the row), and sixteen
// enrolled guards across the three detachments — 4 overdue / stuck, 3 due soon,
// 5 on track, 4 complete — so the tiles read In onboarding 16 · In progress 12 ·
// Completed (30d) 4 · Completion rate 25% (4/16) · Stuck / overdue 4.
//
// Why a curriculum of our own: the default "New Guard Onboarding" curriculum
// already holds the e2e fixture module ("E2E Seed — Required Module",
// e2e/fixtures/seed-db.mjs section 7). Enrolling guide guards there would put
// that fixture's title in the module chips and checklists.
//
// States follow lib/training/dashboard-state.ts with the stock settings (soft
// deadline 14 days, stuck after 7 days without activity): overdue = assigned
// ≥ 14 days ago or idle ≥ 7; due soon = assigned ≥ 11 days ago; else on track.
// Every timestamp is "N days before today at 01:00 PHT", so the numbers sit
// well inside their bands whatever the hour of capture.
//
// Signing in as the guide supervisor makes the app enrol HIM in the default
// curriculum (syncMyEnrollments, throttled by employees.training_enrollment_
// synced_at). He would then appear in his own "Your guards" list under the
// e2e module, so seed (and the capture, via quietSupervisorTraining) removes
// that row and stamps the throttle so it is not recreated for 12 hours.

import { GUIDE_SUPERVISOR, addDays, guardsAt, guideId } from '../guide-world.mjs'

const CURRICULUM_ID = guideId('b2c0', 1)
const MODULES = [
  ['Company Orientation & Code of Conduct', 'Who we are, the code of conduct and your duty to report.'],
  ['Post Orders & Reporting Procedures', 'Reading post orders, the logbook and the daily activity report.'],
  ['Access Control & Visitor Management', 'Gate procedures, visitor logs and escalation.'],
  ['Fire Safety & Emergency Response', 'Evacuation routes, extinguishers and the alarm panel.'],
  ['Use of Force & Incident Reporting', 'Lawful use of force and writing a clear incident report.'],
].map(([title, description], i) => ({ id: guideId('b2d0', i + 1), title, description, position: i + 1 }))
const LESSONS = MODULES.flatMap((m, i) => [0, 1].map((j) => ({
  id: guideId('b2e0', i * 10 + j + 1), module_id: m.id, position: j,
  title: `${m.title} — part ${j + 1}`,
})))

const hv = guardsAt('harborview')
const lake = guardsAt('lakeside')
const bay = guardsAt('bayfront')

// [guard, daysSinceAssigned, daysSinceLastActivity | null, lessonsDone, daysSinceCompleted?]
const COHORT = [
  // Overdue / stuck (4) — bay[1] is the guard the inbox's "stuck in training" notice names.
  [bay[1], 16, null, 0],
  [hv[2], 19, 11, 4],
  [hv[9], 10, 8, 3],
  [lake[3], 15, 6, 7],
  // Due soon (3)
  [hv[5], 12, 2, 6],
  [lake[0], 12, 3, 5],
  [bay[4], 12, 1, 8],
  // On track (5)
  [hv[0], 8, 1, 5],
  [hv[12], 5, 0, 3],
  [hv[18], 3, 1, 2],
  [lake[5], 6, 2, 4],
  [bay[2], 2, 1, 1],
  // Complete (4) — all inside the 30-day "Completed" window
  [hv[1], 30, 3, 10, 3],
  [hv[16], 27, 8, 10, 8],
  [lake[1], 33, 15, 10, 15],
  [bay[0], 38, 22, 10, 22],
]

const at = (today, daysAgo) => new Date(`${addDays(today, -daysAgo)}T01:00:00+08:00`).getTime()
const enrollmentId = (i) => guideId('b2f0', i + 1)
const progressId = (i, k) => guideId('b2a0', i * 16 + k + 1)

/** Remove the supervisor's own auto-enrolment (see header) and hold off the next one. */
export async function quietSupervisorTraining(sb) {
  const { error: e1 } = await sb.from('training_enrollments').delete().eq('employee_id', GUIDE_SUPERVISOR.employeeId)
  if (e1) throw new Error(`[guides] training_enrollments (supervisor): ${e1.message}`)
  const { error: e2 } = await sb.from('employees')
    .update({ training_enrollment_synced_at: new Date().toISOString() }).eq('id', GUIDE_SUPERVISOR.employeeId)
  if (e2) throw new Error(`[guides] employees (supervisor sync stamp): ${e2.message}`)
}

export async function seed({ sb, run, today }) {
  await run('training_curricula', sb.from('training_curricula').upsert([{
    id: CURRICULUM_ID, key: 'guide-guard-onboarding', name: 'Guard Onboarding Track',
    description: 'Five required modules every new guard completes in the first two weeks.',
    applies_to: 'new_guard', is_default: false, active: true, show_to_all: false, retro_enforced: false,
  }], { onConflict: 'id' }))
  await run('training_modules', sb.from('training_modules').upsert(MODULES.map((m) => ({
    id: m.id, curriculum_id: CURRICULUM_ID, title: m.title, description: m.description,
    position: m.position, is_required: true, status: 'published',
  })), { onConflict: 'id' }))
  await run('training_lessons', sb.from('training_lessons').upsert(LESSONS.map((l) => ({
    id: l.id, module_id: l.module_id, position: l.position, type: 'guide', title: l.title,
    guide_markdown: 'Guide text for this lesson.', is_primary_modality: true,
  })), { onConflict: 'id' }))

  const enrollments = []
  const progress = []
  COHORT.forEach(([g, assignedAgo, activityAgo, done, completedAgo], i) => {
    const assigned = at(today, assignedAgo)
    const complete = completedAgo != null
    enrollments.push({
      id: enrollmentId(i), employee_id: g.employeeId, curriculum_id: CURRICULUM_ID,
      status: complete ? 'complete' : 'in_progress',
      assigned_at: new Date(assigned).toISOString(),
      completed_at: complete ? new Date(at(today, completedAgo)).toISOString() : null,
    })
    const last = activityAgo == null ? assigned : at(today, activityAgo)
    for (let k = 0; k < done; k++) {
      const ts = new Date(assigned + ((last - assigned) * (k + 1)) / done).toISOString()
      progress.push({
        id: progressId(i, k), employee_id: g.employeeId, lesson_id: LESSONS[k].id,
        status: 'completed', progress_pct: 100, last_activity_at: ts, completed_at: ts,
      })
    }
  })
  await run('training_enrollments', sb.from('training_enrollments').upsert(enrollments, { onConflict: 'id' }))
  await run('training_lesson_progress', sb.from('training_lesson_progress').upsert(progress, { onConflict: 'id' }))
  await quietSupervisorTraining(sb)
}

export async function revert({ sb, run }) {
  const progressIds = COHORT.flatMap((_, i) => Array.from({ length: 10 }, (__, k) => progressId(i, k)))
  await run('training_lesson_progress', sb.from('training_lesson_progress').delete().in('id', progressIds))
  await run('training_enrollments', sb.from('training_enrollments').delete().in('id', COHORT.map((_, i) => enrollmentId(i))))
  await run('training_lessons', sb.from('training_lessons').delete().in('id', LESSONS.map((l) => l.id)))
  await run('training_modules', sb.from('training_modules').delete().in('id', MODULES.map((m) => m.id)))
  await run('training_curricula', sb.from('training_curricula').delete().eq('id', CURRICULUM_ID))
}
