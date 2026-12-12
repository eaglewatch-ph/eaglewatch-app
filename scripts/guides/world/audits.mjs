// scripts/guides/world/audits.mjs
//
// Guide-world section "audits": the Manhour Audits tab (Supervisors Portal → Audits) lists
// biometric time-clock discrepancies ("violations") grouped into one audit per site and scan period.
//
//   • Harborview Exchange, scan period = the previous payroll cut-off: 14 discrepancies, one or more
//     of every kind the page can show (Successive DO, Workday Pattern, Excessive I/O, No Time IN/OUT,
//     Wrong I/O, both Tardies, Undertime, Relief Late, Equitable DO). 9 await the supervisor, 3 are
//     responded, 2 are dispositioned. Reconciled 40 h before the seed, so the 72 h SLA badge reads
//     about "32h left" (stone); the seed time is the only clock — re-seed right before capturing.
//   • Lakeside Commerce Hub, same period: 4 awaiting, reconciled 60 h ago → about "12h left" (amber).
//   • Harborview, the cut-off before: all 4 dispositioned (a "past" audit under the Dispositioned tab).
//   Single-day discrepancies carry a biometric scan event and a DAR row so the expanded row shows
//   the two records side by side. The DAR rows are DRAFTS on purpose: a submitted DAR row would
//   write dtr_entries (upsert_dtr_from_dar) and move the DMC/deviation figures.
//
// Payroll context (Batch 1, period code, dates) comes from dmc.mjs ensureCalendar.
// Ids: guideId('a201'|'a202'|'a203'|'a204', n) = import batches / violations / scan events / DAR rows.

import { GUARDS, GUIDE_ADMIN, GUIDE_SUPERVISOR, HARBORVIEW_POSTS, DETACHMENTS, addDays, guideId } from '../guide-world.mjs'
import { ensureCalendar, periodsFor } from './dmc.mjs'

const g = (last) => GUARDS.find((x) => x.last === last)
const hm = (date, t) => new Date(`${date}T${t}:00+08:00`).toISOString()
const range = (k) => [`61de${k}-0000-0000-0000-000000000000`, `61de${k}-ffff-ffff-ffff-ffffffffffff`]

// [guard, day offset into the period, shift, type, extra data, state]
const HARBORVIEW = (p) => {
  const d = (n) => addDays(p.start, n)
  return [
    ['Cabangbang', 8, 'DS', 'undertime', { hoursRendered: 10, prescribed: 12, shortfallHours: 2 }, 'awaiting', true],
    ['Villafuerte', 1, 'DS', 'no_time_in', { scanOutAt: hm(d(1), '19:04'), darTimeIn: hm(d(1), '07:00') }, 'awaiting', true],
    ['Encarnacion', 2, 'DS', 'no_time_out', { scanInAt: hm(d(2), '06:58'), darTimeOut: hm(d(2), '19:00') }, 'awaiting', true],
    ['Hilario', 3, 'DS', 'tardiness_duty', { minutesLate: 9, scanInAt: hm(d(3), '07:09'), shiftStartPHT: '07:00' }, 'awaiting', true],
    ['Yabut', 4, 'DS', 'tardiness_mounting', { minutesLate: 12, scanInAt: hm(d(4), '06:57'), mountingCutoffPHT: '06:45' }, 'awaiting', true],
    ['Zaragoza', 5, 'DS', 'wrong_io_setting', { scanInAt: hm(d(5), '19:02'), scanOutAt: hm(d(5), '07:00') }, 'awaiting', true],
    ['Ilagan', 0, 'DS', 'successive_do', { pattern: '5-2', missingDates: [d(6), d(7)] }, 'awaiting', false],
    ['Sarmiento', 0, 'DS', 'workday_pattern', { pattern: '6-1', periodDays: 15, expectedMin: 12, workDaysScanned: 10 }, 'awaiting', false],
    ['Tolentino', 9, 'DS', 'excessive_io', { threshold: 5, clusterSizeIn: 7, clusterSizeOut: 6 }, 'awaiting', true],
    ['Umali', 10, 'NS', 'relief_late_arrival', { minutesLate: 25, reliefExpectedAt: hm(d(10), '19:00'), reliefArrivedAt: hm(d(10), '19:25') }, 'responded', true,
      'Relief guard was held at the previous post after a vehicle incident; the DC was informed by radio.'],
    ['Galvez', 0, 'DS', 'equitable_day_off_violation', { dayOffsTaken: 1, expectedMin: 2, periodDays: 15 }, 'responded', false,
      'The second day-off was moved to the next cut-off on the approved schedule change.'],
    ['Jaramillo', 11, 'DS', 'tardiness_duty', { minutesLate: 7, scanInAt: hm(d(11), '07:07'), shiftStartPHT: '07:00' }, 'responded', true,
      'Biometric clock was down at the lobby; the guard signed the logbook at 07:00.'],
    ['Mallari', 12, 'DS', 'no_time_out', { scanInAt: hm(d(12), '07:01'), darTimeOut: hm(d(12), '19:00') }, 'acknowledged', true],
    ['Sevilla', 13, 'DS', 'tardiness_duty', { minutesLate: 11, scanInAt: hm(d(13), '07:11'), shiftStartPHT: '07:00' }, 'exempt', true],
  ]
}

export async function seed(ctx) {
  const { sb, run, today } = ctx
  await ensureCalendar(ctx)
  // Start from scratch each run: the rows below are inserted with ignoreDuplicates under sequence ids dated from the
  // previous cut-off, so a re-seed on a later day would otherwise keep the old period's rows and skip the new ones.
  await revert(ctx)
  const { previous } = periodsFor(today)
  const before = { start: addDays(previous.start, -15), end: addDays(previous.start, -1) }
  const now = Date.now()
  const hoursAgo = (h) => new Date(now - h * 3_600_000).toISOString()
  const harborview = DETACHMENTS.harborview, lakeside = DETACHMENTS.lakeside

  const batches = [
    { id: guideId('a201', 1), det: harborview, period: previous, file: 'harborview-cutoff.csv', reconciled: hoursAgo(40) },
    { id: guideId('a201', 2), det: lakeside, period: previous, file: 'lakeside-cutoff.csv', reconciled: hoursAgo(60) },
    { id: guideId('a201', 3), det: harborview, period: before, file: 'harborview-previous-cutoff.csv', reconciled: hoursAgo(24 * 20) },
  ]
  await run('biometric_import_batches', sb.from('biometric_import_batches').upsert(batches.map((b, i) => ({
    id: b.id, detachment_id: b.det.id, uploaded_by: GUIDE_ADMIN.userId, period_start: b.period.start, period_end: b.period.end,
    file_path: `guide-world/${b.file}`, original_filename: b.file, uploaded_at: hoursAgo(i === 2 ? 24 * 21 : 48),
    row_count: 1800 - i * 400, dedup_event_count: 640 - i * 150, violation_count: [14, 4, 4][i], unmapped_count: 0,
    status: 'published', dar_reconciled_at: b.reconciled,
  })), { onConflict: 'id' }))

  const violations = [], events = [], dars = []
  let vn = 0
  HARBORVIEW(previous).forEach(([last, off, shift, type, data, state, single, response], i) => {
    const guard = g(last), date = addDays(previous.start, off), id = guideId('a202', ++vn)
    violations.push(row(id, batches[0].id, harborview, guard, date, shift, type, data, state, response))
    if (!single) return
    const t0 = shift === 'DS' ? '07:00' : '19:00', t1 = shift === 'DS' ? '19:00' : '07:00'
    const endDate = shift === 'DS' ? date : addDays(date, 1)
    events.push({
      id: guideId('a203', vn), import_batch_id: batches[0].id, detachment_id: harborview.id, guard_id: guard.employeeId, work_date: date, shift,
      event_type: 'paired', in_at: type === 'no_time_in' ? null : hm(date, type === 'tardiness_duty' ? '07:09' : t0.replace(':00', ':02')),
      out_at: type === 'no_time_out' ? null : type === 'undertime' ? hm(date, '17:02') : hm(endDate, t1.replace(':00', ':03')),
      cluster_size_in: 1, cluster_size_out: 1, source_scan_ids: [],
    })
    dars.push({
      id: guideId('a204', vn), detachment_id: harborview.id, post_id: HARBORVIEW_POSTS[5 + (i % 16)].id, work_date: date, shift, guard_id: guard.employeeId,
      time_in: hm(date, t0), time_out: hm(endDate, t1), status_code: 'present', draft_or_submitted: 'draft',
      notes: type === 'undertime' ? 'Relief arrived early at 17:00; turnover logged.' : null,
    })
  })
  const lake = [['Ignacio', 3, 'DS', 'tardiness_duty', { minutesLate: 16, scanInAt: hm(addDays(previous.start, 3), '06:16'), shiftStartPHT: '06:00' }],
    ['Javier', 5, 'DS', 'no_time_out', { scanInAt: hm(addDays(previous.start, 5), '05:58'), darTimeOut: hm(addDays(previous.start, 5), '18:00') }],
    ['Tanglao', 7, 'DS', 'undertime', { hoursRendered: 11, prescribed: 12, shortfallHours: 1 }],
    ['Pangan', 9, 'NS', 'wrong_io_setting', { scanInAt: hm(addDays(previous.start, 9), '18:01'), scanOutAt: hm(addDays(previous.start, 10), '06:00') }]]
  lake.forEach(([last, off, shift, type, data]) => {
    violations.push(row(guideId('a202', ++vn), batches[1].id, lakeside, g(last), addDays(previous.start, off), shift, type, data, 'awaiting'))
  })
  ;[['Gaspar', 1, 'tardiness_duty', { minutesLate: 8, scanInAt: hm(addDays(before.start, 1), '07:08'), shiftStartPHT: '07:00' }, 'acknowledged'],
    ['Hizon', 4, 'no_time_in', { scanOutAt: hm(addDays(before.start, 4), '19:03'), darTimeIn: hm(addDays(before.start, 4), '07:00') }, 'exempt'],
    ['Lumbao', 6, 'undertime', { hoursRendered: 11, prescribed: 12, shortfallHours: 1 }, 'acknowledged'],
    ['Fronda', 9, 'tardiness_mounting', { minutesLate: 5, scanInAt: hm(addDays(before.start, 9), '06:50'), mountingCutoffPHT: '06:45' }, 'resolved']]
    .forEach(([last, off, type, data, state]) => {
      violations.push(row(guideId('a202', ++vn), batches[2].id, harborview, g(last), addDays(before.start, off), 'DS', type, data, state))
    })

  await run('biometric_violations', sb.from('biometric_violations').upsert(violations, { onConflict: 'id', ignoreDuplicates: true }))
  await run('biometric_scan_events', sb.from('biometric_scan_events').upsert(events, { onConflict: 'id', ignoreDuplicates: true }))
  // A DAR row another section already wrote for the same post/date/shift wins; ours is skipped.
  for (const d of dars) {
    const { data: taken } = await sb.from('dar_entries').select('id').eq('detachment_id', d.detachment_id).eq('work_date', d.work_date).eq('post_id', d.post_id).eq('shift', d.shift).maybeSingle()
    if (!taken) await run('dar_entries', sb.from('dar_entries').upsert(d, { onConflict: 'id' }))
  }
}

function row(id, batchId, det, guard, date, shift, type, data, state, response) {
  const dispositioned = ['acknowledged', 'exempt', 'resolved'].includes(state)
  return {
    id, import_batch_id: batchId, detachment_id: det.id, guard_id: guard.employeeId, work_date: date, shift, violation_type: type,
    violation_data: data, status: dispositioned ? state : 'pending',
    supervisor_response: response ?? null,
    supervisor_responded_at: response ? new Date(Date.now() - 20 * 3_600_000).toISOString() : null,
    supervisor_responded_by: response ? GUIDE_SUPERVISOR.userId : null,
  }
}

export async function revert({ sb, run }) {
  for (const [table, kind] of [['biometric_violations', 'a202'], ['biometric_scan_events', 'a203'], ['dar_entries', 'a204'], ['biometric_import_batches', 'a201']]) {
    await run(table, sb.from(table).delete().gte('id', range(kind)[0]).lte('id', range(kind)[1]))
  }
}
