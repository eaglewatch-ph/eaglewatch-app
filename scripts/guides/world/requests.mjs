// scripts/guides/world/requests.mjs
//
// Guide-world section "requests": the Movements & Requests page for Harborview
// Exchange (mr-overview / mr-tiles / mr-form / mr-statuses figures).
//
//  • Summary strip: 3 requests pending, 3 movements awaiting review, 2 guards
//    out (the sick-leave guard from roster.mjs and a guard on approved vacation
//    leave below), plus an "Upcoming this week" strip (an approved swap day-off
//    two days out, and the two out guards' expected returns).
//  • Guard Movements: movements already filed — a mix of pending, acknowledged,
//    flagged, cancelled and a finished emergency leave. Pending movements do not
//    change the guard's status (the admin's acknowledgement does), so they leave
//    the roster counts alone; only the two acknowledged leaves below take a guard
//    off duty, which is what roster.mjs's arithmetic (39 on duty) assumes.
//  • Guard Requests: all four types (Vacation Leave, Swap Day-off, Consecutive
//    Day-off, Transfer) in all four statuses (pending, approved, flagged,
//    cancelled). Written the way the app writes them (invariant #12): a request
//    never changes employees.status on approval; the nightly cron materializes it
//    on its start date. The one approved vacation leave that has already started
//    is therefore stored as the materialized state — an acknowledged
//    on_vacation_leave movement linked from the request, and the guard's status.
//  • demand_snapshots for today: the request form's site-impact panel and the
//    request detail page throw without a snapshot at or before the date. This
//    one is a stamped row matching the roster arithmetic (31 required, 39 on
//    duty, 4:1), so the panel's "Detachment Details" agree with the Roster page.
//
// Dates are relative to ctx.today; the base resets employee statuses on every
// run, so the vacation guard's status is set explicitly here.

import {
  DETACHMENTS, GUARDS, GUIDE_ADMIN, GUIDE_SUPERVISOR, addDays, guideId,
} from '../guide-world.mjs'

const harborview = DETACHMENTS.harborview
const guard = (last) => {
  const g = GUARDS.find((p) => p.detachment === 'harborview' && p.last === last)
  if (!g) throw new Error(`[guides] requests: no Harborview guard named ${last}`)
  return g
}
/** An instant for `hhmm` Philippine time on `day`. */
const phtIso = (day, hhmm) => new Date(`${day}T${hhmm}:00+08:00`).toISOString()

const VL_GUARD = guard('Fronda')
const VL_REQUEST_ID = guideId('f2a0', 1)
const VL_MOVEMENT_ID = guideId('f2b0', 1)
const SNAPSHOT_ID = guideId('f2d0', 1)

// ── Guard requests ───────────────────────────────────────────────────────────
// `start`/`end` are days from today; `filed` is how many days ago it was filed.
const REQUESTS = [
  { n: 1, type: 'vacation_leave', status: 'approved', last: 'Fronda', start: -3, end: 4, filed: 12,
    reason: 'Family vacation in the province — letter attached.', rec: 'yes', recReason: 'Good attendance; relievers available.',
    location: 'Bohol', approved: 10 },
  { n: 2, type: 'swap_day_off', status: 'approved', last: 'Zaragoza', start: 2, end: null, filed: 1,
    reason: 'Needs the day for a family event; co-guard Hilario agreed to cover.', rec: 'yes', recReason: 'Coverage confirmed.',
    approved: 0 },
  { n: 3, type: 'vacation_leave', status: 'approved', last: 'Mangubat', start: 12, end: 18, filed: 6,
    reason: 'Annual vacation with family.', rec: 'yes', recReason: 'Filed well in advance.', location: 'Cebu', approved: 4 },
  { n: 4, type: 'vacation_leave', status: 'pending', last: 'Hizon', start: 9, end: 15, filed: 3,
    reason: 'Family vacation in the province — letter attached.', rec: 'yes', recReason: 'Within the leave allowance.', location: 'Batangas' },
  { n: 5, type: 'swap_day_off', status: 'pending', last: 'Lumbao', start: 5, end: null, filed: 0,
    reason: 'Needs to attend a school meeting for his child.', rec: 'yes', recReason: 'A co-guard can cover.' },
  { n: 6, type: 'transfer', status: 'pending', last: 'Yabut', start: 14, end: null, filed: 5,
    reason: 'Lives near Lakeside Commerce Hub and asks to be posted there.', rec: 'no', recReason: 'Harborview is short of day-shift relievers.' },
  { n: 7, type: 'consecutive_day_off', status: 'flagged', last: 'Mercado', start: 6, end: 7, filed: 2,
    reason: 'Two rest days in a row to travel for a family matter.', rec: 'for_revision', recReason: 'Dates overlap another leave.',
    adminNote: 'Please confirm the co-guards agreed to cover, then re-submit.', flagged: 1 },
  { n: 8, type: 'vacation_leave', status: 'cancelled', last: 'Sabino', start: 20, end: 24, filed: 4,
    reason: 'Planned trip, since postponed.', rec: 'yes', recReason: 'Within the leave allowance.', location: 'Davao', cancelled: 2 },
]

// ── Guard movements ──────────────────────────────────────────────────────────
// `eff`/`ret` are days from today; `filed` is how many days ago it was filed.
const MOVEMENTS = [
  { n: 2, type: 'on_emergency_leave', status: 'pending', last: 'Fajardo', eff: 0, ret: 3, filed: 0,
    notes: 'Mother was admitted to the hospital overnight; the guard is staying with her.' },
  { n: 3, type: 'on_sick_leave', status: 'pending', last: 'Templo', eff: -1, ret: 1, filed: 1,
    notes: 'Stomach flu; texted the supervisor before shift.' },
  { n: 4, type: 'on_training_leave', status: 'pending', last: 'Sevilla', eff: 4, ret: 6, filed: 1,
    notes: 'Annual refresher training at the agency academy.' },
  { n: 5, type: 'on_emergency_leave', status: 'back_to_duty', last: 'Lorenzana', eff: -9, ret: -6, filed: 9,
    notes: 'Typhoon damage at home; returned to duty on schedule.', reviewed: true },
  { n: 6, type: 'on_educational_leave', status: 'flagged', last: 'Samonte', eff: 3, ret: 30, filed: 3,
    notes: 'Evening classes for the next semester.', reviewerNotes: 'Please attach the enrolment form.', reviewed: true },
  { n: 7, type: 'on_sick_leave', status: 'cancelled', last: 'Mallari', eff: -2, ret: -1, filed: 2,
    notes: 'Filed in error — the guard reported for duty.', reviewed: true },
]

export async function seed({ sb, run, today }) {
  // The vacation-leave guard's movement exists first so the request can link to it.
  await run('vacation movement', sb.from('guard_movement_reports').upsert({
    id: VL_MOVEMENT_ID,
    submitted_by: GUIDE_ADMIN.userId,
    guard_id: VL_GUARD.employeeId,
    detachment_id: harborview.id,
    movement_type: 'on_vacation_leave',
    review_status: 'acknowledged',
    applied_to_status: true,
    effective_date: addDays(today, -3),
    expected_return: addDays(today, 4),
    notes: 'Approved vacation leave (request on file).',
    reviewer_id: GUIDE_ADMIN.userId,
    reviewed_at: phtIso(addDays(today, -3), '06:00'),
    created_at: phtIso(addDays(today, -3), '06:00'),
  }, { onConflict: 'id' }))

  await run('movements', sb.from('guard_movement_reports').upsert(MOVEMENTS.map((m) => ({
    id: guideId('f2b0', m.n),
    submitted_by: GUIDE_SUPERVISOR.userId,
    guard_id: guard(m.last).employeeId,
    detachment_id: harborview.id,
    movement_type: m.type,
    review_status: m.status,
    applied_to_status: false,
    effective_date: addDays(today, m.eff),
    expected_return: addDays(today, m.ret),
    notes: m.notes,
    reviewer_id: m.reviewed ? GUIDE_ADMIN.userId : null,
    reviewed_at: m.reviewed ? phtIso(addDays(today, -m.filed), '14:00') : null,
    reviewer_notes: m.reviewerNotes ?? null,
    cancelled_at: m.status === 'cancelled' ? phtIso(addDays(today, -1), '10:00') : null,
    cancelled_by: m.status === 'cancelled' ? GUIDE_SUPERVISOR.userId : null,
    cancel_reason: m.status === 'cancelled' ? 'Filed in error' : null,
    created_at: phtIso(addDays(today, -m.filed), '08:45'),
  })), { onConflict: 'id' }))

  await run('requests', sb.from('guard_requests').upsert(REQUESTS.map((r) => {
    const filedDay = addDays(today, -r.filed)
    return {
      id: guideId('f2a0', r.n),
      request_type: r.type,
      status: r.status,
      subject_guard_id: guard(r.last).employeeId,
      filing_supervisor_id: GUIDE_SUPERVISOR.userId,
      detachment_id: harborview.id,
      start_date: addDays(today, r.start),
      end_date: r.end == null ? null : addDays(today, r.end),
      date_submitted: filedDay,
      reason: r.reason,
      location_during_leave: r.location ?? null,
      supervisor_recommendation: r.rec,
      supervisor_reason: r.recReason,
      admin_note: r.adminNote ?? null,
      filed_at: phtIso(filedDay, '09:30'),
      created_at: phtIso(filedDay, '09:30'),
      approved_at: r.approved != null ? phtIso(addDays(today, -r.approved), '11:00') : null,
      approved_by: r.approved != null ? GUIDE_ADMIN.userId : null,
      flagged_at: r.flagged != null ? phtIso(addDays(today, -r.flagged), '11:00') : null,
      flagged_by: r.flagged != null ? GUIDE_ADMIN.userId : null,
      cancelled_at: r.cancelled != null ? phtIso(addDays(today, -r.cancelled), '16:00') : null,
      cancelled_by: r.cancelled != null ? GUIDE_SUPERVISOR.userId : null,
      cancelled_actor_role: r.cancelled != null ? 'supervisor' : null,
    }
  }), { onConflict: 'id' }))
  // The request that has already started carries its materialized movement.
  await run('request link', sb.from('guard_requests')
    .update({ materialized_movement_id: VL_MOVEMENT_ID }).eq('id', VL_REQUEST_ID))
  await run('vacation guard status', sb.from('employees')
    .update({ status: 'on_vacation_leave' }).eq('id', VL_GUARD.employeeId))

  // demand_snapshots has two unique keys: the primary key (id) and (detachment_id, snapshot_date). This
  // row has a fixed id but is dated today, and the upsert below only arbitrates on the date key, so a
  // re-seed on a LATER day would insert the same id under a new date and fail on the primary key.
  // Clear our own row by id first; the upsert then still takes over a row the nightly snapshot job
  // already wrote for today (and revert() below removes whichever one it ends up as).
  await run('demand snapshot (clear)', sb.from('demand_snapshots').delete().eq('id', SNAPSHOT_ID))
  // Stamped pool row (this site is its own pool) + the legacy columns, matching
  // the Roster page: 20 DS + 11 NS required, 39 on duty, 4:1 → 7.75 relievers.
  await run('demand snapshot', sb.from('demand_snapshots').upsert({
    id: SNAPSHOT_ID,
    detachment_id: harborview.id,
    snapshot_date: today,
    actual_gds: 39, on_duty_count: 39, req_reg_gds: 31,
    regular_ds_count: 20, regular_ns_count: 11, augment_ds_count: 0, augment_ns_count: 0,
    gd_weekly_reduction: 0, req_reliever_4_1: 7.75, required_relievers_count: 7, actual_reliever: 8,
    status_sl: 1, status_vl: 1,
    pool_detachment_id: harborview.id, pool_on_duty: 39, pool_incoming: 0,
    pool_reg_ds: 20, pool_reg_ns: 11, pool_aug_ds: 0, pool_aug_ns: 0,
    pool_week_peak_ds: 20, pool_week_peak_ns: 11, pool_week_red: 0, pool_today_red: 0,
    pool_k: 4, pool_reliever_demand_frac: 7.75, pool_member_count: 1,
  }, { onConflict: 'detachment_id,snapshot_date' }))
}

export async function revert({ sb, run }) {
  await run('requests', sb.from('guard_requests').delete().in('id', REQUESTS.map((r) => guideId('f2a0', r.n))))
  await run('vacation guard status', sb.from('employees').update({ status: 'on_duty' }).eq('id', VL_GUARD.employeeId))
  await run('movements', sb.from('guard_movement_reports').delete()
    .in('id', [VL_MOVEMENT_ID, ...MOVEMENTS.map((m) => guideId('f2b0', m.n))]))
  await run('demand snapshot', sb.from('demand_snapshots').delete().eq('id', SNAPSHOT_ID))
}
