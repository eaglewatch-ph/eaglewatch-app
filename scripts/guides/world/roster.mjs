// scripts/guides/world/roster.mjs
//
// Guide-world section "roster": what the supervisor Roster page needs to look
// lived-in for Harborview Exchange (roster-matrix / roster-onduty /
// roster-actions figures).
//
//  • The computation table is live arithmetic over rows the base already holds:
//    IDOF authorizes 20 DS + 11 NS = 31 regular posts on a weekday, the ratio
//    is 4:1, and 41 guards + supervisors are on duty. Two of them are taken off
//    duty below (one sick, one on vacation — see requests.mjs), so 39 are on duty:
//    cushion 8 against 7 relievers needed (31 / 4, floored), MDDBDO 31 / 8 = 3.9
//    days — inside the 4-day work-rest ratio, i.e. a healthy "WITH DAY-OFF" site.
//    Nothing in the IDOF is edited here: the base owns it and the other sections
//    count against the same authorization.
//  • Arrival Sound-off is switched on for Harborview (kill-switch is the
//    ARRIVAL_SOUNDOFF_ENABLED env var of the running app). Six guards hold an
//    acknowledged Assignment Order, so the On Duty table has a mix of states:
//    two overdue (the order started yesterday, nobody confirmed), two pending (the
//    order starts tomorrow, so they stay pending whatever the time of day the
//    figure is captured), two arrived (one on time, one late — sounded off today,
//    relayed by the supervisor). They are the alphabetically first guards, so the
//    phone card list shows the pills without scrolling past other guards.
//  • One guard (Gaspar) has been on sick leave for four days, with two
//    3rd-day calls logged, which is what the 3rd-Day Leave Update modal lists.
//    Only sick / emergency / paternity / maternity leave gets that modal (not VL).
//
// Dates are relative to ctx.today. Employee statuses are set explicitly because
// the base re-upserts every employee as on_duty each time it runs.

import {
  DETACHMENTS, GUARDS, GUIDE_ADMIN, GUIDE_SUPERVISOR, SUPERVISORS, addDays, guideId,
} from '../guide-world.mjs'

const harborview = DETACHMENTS.harborview
const guard = (last) => {
  const g = GUARDS.find((p) => p.detachment === 'harborview' && p.last === last)
  if (!g) throw new Error(`[guides] roster: no Harborview guard named ${last}`)
  return g
}

/** An instant for `hhmm` Philippine time on `day`. */
const phtIso = (day, hhmm) => new Date(`${day}T${hhmm}:00+08:00`).toISOString()

// state: how the obligation reads on the roster today. `day` is the order's
// effective date relative to today; `soundedOff` is the PHT time it was confirmed.
const ARRIVALS = [
  { last: 'Abesamis', shift: 'DS', day: -1, state: 'overdue', control: '26-10-001' },
  { last: 'Basilio', shift: 'DS', day: 1, state: 'pending', control: '26-10-002' },
  { last: 'Benitez', shift: 'DS', day: 0, state: 'on time', soundedOff: '06:50', control: '26-10-003' },
  { last: 'Bernal', shift: 'NS', day: -1, state: 'overdue', control: '26-10-004' },
  { last: 'Calaguas', shift: 'NS', day: 1, state: 'pending', control: '26-10-005' },
  { last: 'Dalusong', shift: 'DS', day: 0, state: 'late', soundedOff: '07:40', control: '26-10-006' },
]

/**
 * The effective date of `employeeId`'s assignment order, or null when it has none. From that day on
 * the guard must not be on Harborview's DAR or sound off (dar.mjs, dmc.mjs): the roster reads either
 * as the arrival, which would flip an overdue or pending pill. The on-time / late arrivals come only
 * from the sound-offs seeded below.
 */
export function arrivalOrderDate(employeeId, today) {
  const a = ARRIVALS.find((x) => guard(x.last).employeeId === employeeId)
  return a ? addDays(today, a.day) : null
}

const SICK_GUARD = guard('Gaspar')
const SICK_MOVEMENT_ID = guideId('f1b0', 1)
const CALLER = SUPERVISORS.find((s) => s.last === 'Lacsamana') // the ADC makes the follow-up calls

const arrivalMovementId = (i) => guideId('f1a0', i + 1)
const soundoffId = (i) => guideId('f1c0', i + 1)
const callId = (i) => guideId('f1d0', i + 1)

export async function seed({ sb, run, today }) {
  // Arrival Sound-off on for Harborview only; the windows stay at the app defaults.
  await run('detachment arrival flag', sb.from('detachments')
    .update({ is_arrival_soundoff_enabled: true }).eq('id', harborview.id))

  await run('assignment orders', sb.from('guard_movement_reports').upsert(ARRIVALS.map((a, i) => {
    const effective = addDays(today, a.day)
    return {
      id: arrivalMovementId(i),
      submitted_by: GUIDE_ADMIN.userId,
      guard_id: guard(a.last).employeeId,
      detachment_id: harborview.id,
      movement_type: 'assignment_order',
      review_status: 'acknowledged',
      applied_to_status: true,
      effective_date: effective,
      notes: 'Posted to Harborview Exchange.',
      reviewer_id: GUIDE_ADMIN.userId,
      reviewed_at: phtIso(addDays(effective, -1), '09:00'),
      ao_shift: a.shift,
      shift: a.shift,
      ao_report_time: a.shift === 'DS' ? '07:00:00' : '19:00:00',
      ao_control_no: a.control,
      created_at: phtIso(addDays(effective, -1), '08:30'),
    }
  }), { onConflict: 'id' }))

  // Relayed by the on-site supervisor (a call to the post), the common way an
  // arrival is recorded when the guard has no phone data.
  const arrived = ARRIVALS.map((a, i) => ({ a, i })).filter(({ a }) => a.soundedOff)
  await run('arrival sound-offs', sb.from('deployment_soundoffs').upsert(arrived.map(({ a, i }) => ({
    id: soundoffId(i),
    movement_id: arrivalMovementId(i),
    guard_id: guard(a.last).employeeId,
    detachment_id: harborview.id,
    recorded_by: GUIDE_SUPERVISOR.userId,
    recorded_by_role: 'supervisor',
    method: 'relayed',
    sounded_off_at: phtIso(addDays(today, a.day), a.soundedOff),
    channel: 'sms',
    note: 'Guard texted the supervisor on arrival at the post.',
  })), { onConflict: 'id' }))

  // The guard on sick leave: acknowledged movement, out status, two 3rd-day calls.
  await run('sick leave movement', sb.from('guard_movement_reports').upsert({
    id: SICK_MOVEMENT_ID,
    submitted_by: GUIDE_SUPERVISOR.userId,
    guard_id: SICK_GUARD.employeeId,
    detachment_id: harborview.id,
    movement_type: 'on_sick_leave',
    review_status: 'acknowledged',
    applied_to_status: true,
    prior_status: 'on_duty',
    effective_date: addDays(today, -4),
    expected_return: addDays(today, 2),
    notes: 'Fever and cough; rest advised by the clinic.',
    sl_sakit: 'Fever and cough',
    reviewer_id: GUIDE_ADMIN.userId,
    reviewed_at: phtIso(addDays(today, -4), '10:00'),
    created_at: phtIso(addDays(today, -4), '08:15'),
  }, { onConflict: 'id' }))
  await run('sick guard status', sb.from('employees').update({ status: 'on_sick_leave' }).eq('id', SICK_GUARD.employeeId))

  const calls = [
    { day: -3, remarks: 'Spoke with the guard. Still running a fever; he will see the clinic again tomorrow.' },
    { day: -1, remarks: 'Fever is down. Doctor advises two more days of rest before clearing him for duty.' },
  ]
  await run('3rd-day calls', sb.from('leave_3rd_day_status').upsert(calls.map((c, i) => ({
    id: callId(i),
    guard_id: SICK_GUARD.employeeId,
    submitted_by: GUIDE_SUPERVISOR.userId,
    leave_type: 'sick',
    report_date: addDays(today, c.day),
    contacted_by: `${CALLER.first} ${CALLER.last}`,
    contact_number: SICK_GUARD.phone,
    condition_update: c.remarks,
    parent_movement_id: SICK_MOVEMENT_ID,
    created_at: phtIso(addDays(today, c.day), '15:20'),
  })), { onConflict: 'id' }))
}

export async function revert({ sb, run }) {
  await run('3rd-day calls', sb.from('leave_3rd_day_status').delete().in('id', [0, 1].map(callId)))
  await run('arrival sound-offs', sb.from('deployment_soundoffs').delete().in('id', ARRIVALS.map((_, i) => soundoffId(i))))
  await run('sick guard status', sb.from('employees').update({ status: 'on_duty' }).eq('id', SICK_GUARD.employeeId))
  await run('roster movements', sb.from('guard_movement_reports').delete()
    .in('id', [SICK_MOVEMENT_ID, ...ARRIVALS.map((_, i) => arrivalMovementId(i))]))
  await run('detachment arrival flag', sb.from('detachments')
    .update({ is_arrival_soundoff_enabled: false }).eq('id', harborview.id))
}
