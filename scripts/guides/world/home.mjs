// scripts/guides/world/home.mjs
//
// Guide-world section "home": what the Supervisors Portal home still lacks once
// every other section is seeded. The four status cards and most deeper cards
// read rows the other sections own (requests, DAR, deviation, notifications,
// fatigue …); this section adds the four they have no rows for:
//
//  • Open AWOL (status card) and Out Guards. Two open cases, in different
//    stages: Ilagan at Harborview was confirmed an hour ago (status
//    awol_confirmed, no letter yet — the inbox's critical "confirmed AWOL"
//    notification in notifications.mjs is about the same guard), and a Lakeside
//    guard whose first letter was mailed nine days ago (awol_notice_sent). Rows
//    follow the e2e awol-notices fixture: the case first (its trigger mirrors
//    the notice sequence onto the employee), the status set explicitly after.
//    Harborview loses one on-duty guard to this, which leaves its roster
//    cushion equal to the relievers it needs (COMPLETE, not WITH DAY-OFF) —
//    the base's 41 minus sick, vacation and this AWOL.
//  • My Allowance (this period): the supervisor's allowance row for each of the
//    three sites (client + agency subsidy, ₱5,000 + ₱2,500 + ₱2,000 = ₱9,500
//    on the card). The card sums the stored actuals, so no position or shift
//    is needed on the base's supervisor links.
//  • Birthdays (this week): four guards with a birthday today, in 2, 4 and 6
//    days. Only MM-DD is read; the birth years are invented.
//  • Expiring Docs (next 30 days): five documents expiring in 4–28 days (the
//    first one inside the red ≤ 7-day band). Three guards also hold documents
//    that expired recently. They are the guards of the inbox's "3 guards with expired
//    201 documents" digest (notifications.mjs): its bands list these four documents
//    at these ages, and the digest's headline (5 documents) and "Licences: 1 expired"
//    line also count Harborview's expired security licence (licences.mjs, hv[11]).
//  • Off Today: three Lakeside / Bayfront guards who are not on today's DAR
//    filed a day_off sound-off this morning. Not Harborview: today is a
//    DAR-owned date, so the DMC page lists a day-off sound-off with no submitted
//    DAR entry under its site, and the DMC figures are framed on Harborview.
//
// Not seeded on purpose: pipeline guards (Onboarding stays at 0 — new_guard /
// for_ojt rows would show on the Roster's Pending section and the training
// lists) and incidents (no supervisor-visible incident source in the guide world).
//
// Dates are relative to ctx.today. Document-expiry and birth_date columns are
// the ones base.mjs leaves alone, so re-seeding base does not undo them.

import {
  DETACHMENTS, GUIDE_ADMIN, GUIDE_SUPERVISOR, addDays, guardsAt, guideId,
} from '../guide-world.mjs'

const hq = DETACHMENTS.harborview
const hv = guardsAt('harborview')
const lake = guardsAt('lakeside')
const bay = guardsAt('bayfront')

const phtIso = (day, hhmm) => new Date(`${day}T${hhmm}:00+08:00`).toISOString()
const ago = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()

// ── AWOL ────────────────────────────────────────────────────────────────────
const AWOL_CASES = [
  // hv[7] is the guard the inbox's AWOL notification names.
  { n: 1, guard: hv[7], det: hq.id, status: 'awol_confirmed', lastDuty: -4, seq: 0, confirmedAgoH: 1, shift: 'DS' },
  { n: 2, guard: lake[3], det: DETACHMENTS.lakeside.id, status: 'awol_notice_sent', lastDuty: -16, seq: 1, confirmedAgoH: 12 * 24, shift: 'NS',
    notice: { sent: -9, receipt: 'RR-000000102PH' } },
]
const caseId = (n) => guideId('b4a1', n)

// ── Allowance: per site, client- and agency-subsidized amounts ───────────────────
const ALLOWANCE = [
  { n: 1, det: hq.id, client: '3000', agency: '2000' },
  { n: 2, det: DETACHMENTS.lakeside.id, client: '1500', agency: '1000' },
  { n: 3, det: DETACHMENTS.bayfront.id, client: '1200', agency: '800' },
]
const allowanceId = (n) => guideId('b4e0', n)

// ── Birthdays ───────────────────────────────────────────────────────────────
const BIRTHDAYS = [
  { guard: hv[2], inDays: 0, year: 1987 },
  { guard: hv[16], inDays: 2, year: 1991 },
  { guard: lake[2], inDays: 4, year: 1984 },
  { guard: hv[25], inDays: 6, year: 1993 },
]

// ── Documents (keys are document_types.key) ─────────────────────────────────
export const DOCS = [
  // expiring soon — the Expiring Docs card
  { n: 1, guard: hv[5], key: 'security_license', inDays: 4 },
  { n: 2, guard: hv[9], key: 'police_clearance', inDays: 9 },
  { n: 3, guard: lake[1], key: 'nbi_clearance', inDays: 17 },
  { n: 4, guard: hv[22], key: 'drug_test', inDays: 23 },
  { n: 5, guard: bay[2], key: 'neuro_psych', inDays: 28 },
  // already expired — what the 201 backlog digest in the inbox lists
  { n: 6, guard: hv[14], key: 'nbi_clearance', inDays: -42 },
  { n: 7, guard: hv[14], key: 'barangay_clearance', inDays: -15 },
  { n: 8, guard: hv[20], key: 'drug_test', inDays: -19 },
  { n: 9, guard: hv[11], key: 'police_clearance', inDays: -6 },
]
const docId = (n) => guideId('b4d0', n)

// ── Off Today: Lakeside / Bayfront guards with no row on today's DAR ───────
// (dar.mjs has seeded it; the AWOL guards file nothing).
async function dayOffGuardsFor(sb, today) {
  const sites = [DETACHMENTS.lakeside.id, DETACHMENTS.bayfront.id]
  const { data, error } = await sb.from('dar_entries').select('guard_id').in('detachment_id', sites).eq('work_date', today)
  if (error) throw new Error(`[guides] home: read today's DAR: ${error.message}`)
  const onDar = new Set((data ?? []).map((r) => r.guard_id))
  const awol = new Set(AWOL_CASES.map((c) => c.guard))
  const off = [...lake, ...bay].filter((g) => !onDar.has(g.employeeId) && !awol.has(g)).slice(0, 3)
  if (off.length < 3) throw new Error(`[guides] home: only ${off.length} Lakeside/Bayfront guards are off today`)
  return off
}
const dayOffId = (n) => guideId('b4c0', n)
const accountOf = (g) => guideId('a1a0', parseInt(g.employeeId.slice(-12), 16)) // dmc.mjs: one login per guard

export async function seed({ sb, run, today }) {
  const dayOffGuards = await dayOffGuardsFor(sb, today)
  // AWOL: case first (the trigger mirrors notice_sequence), then the status.
  await run('awol_cases', sb.from('awol_cases').upsert(AWOL_CASES.map((c) => ({
    id: caseId(c.n),
    employee_id: c.guard.employeeId,
    detachment_id: c.det,
    reason: 'plain',
    last_duty_date: addDays(today, c.lastDuty),
    shift: c.shift,
    current_notice_sequence: c.seq,
    hold_state: 'eligible',
    detection_reason: 'no_show',
    confirmed_by: GUIDE_ADMIN.userId,
    confirmed_at: ago(c.confirmedAgoH),
  })), { onConflict: 'id' }))
  const notices = AWOL_CASES.filter((c) => c.notice)
  await run('awol_notices', sb.from('awol_notices').upsert(notices.map((c) => ({
    case_id: caseId(c.n), sequence: 1, date_sent: addDays(today, c.notice.sent),
    registry_receipt_no: c.notice.receipt, delivery_status: 'mailed',
  })), { onConflict: 'case_id,sequence' }))
  for (const c of AWOL_CASES) {
    await run(`awol status ${c.n}`, sb.from('employees').update({ status: c.status }).eq('id', c.guard.employeeId))
  }

  await run('detachment_supervisor_allowance', sb.from('detachment_supervisor_allowance').upsert(ALLOWANCE.map((a) => ({
    id: allowanceId(a.n), detachment_id: a.det, employee_id: GUIDE_SUPERVISOR.employeeId,
    client_subsidized: a.client, agency_subsidized: a.agency, effective_from: addDays(today, -60), effective_to: null,
  })), { onConflict: 'id' }))

  for (const b of BIRTHDAYS) {
    const day = addDays(today, b.inDays)
    await run('birth_date', sb.from('employees').update({ birth_date: `${b.year}-${day.slice(5)}` }).eq('id', b.guard.employeeId))
  }

  const { data: types, error: typesErr } = await sb.from('document_types').select('id, key').in('key', [...new Set(DOCS.map((d) => d.key))])
  if (typesErr) throw new Error(`[guides] document_types: ${typesErr.message}`)
  const typeId = Object.fromEntries((types ?? []).map((t) => [t.key, t.id]))
  for (const d of DOCS) if (!typeId[d.key]) throw new Error(`[guides] home: no document type ${d.key}`)
  await run('employee_document_records', sb.from('employee_document_records').upsert(DOCS.map((d) => ({
    id: docId(d.n),
    employee_id: d.guard.employeeId,
    document_type_id: typeId[d.key],
    issue_date: addDays(today, d.inDays - 365),
    expiry_date: addDays(today, d.inDays),
  })), { onConflict: 'id' }))
  // The LESC date the Expiring Files page also reads.
  await run('license_expiry_date', sb.from('employees')
    .update({ license_expiry_date: addDays(today, DOCS[0].inDays) }).eq('id', DOCS[0].guard.employeeId))

  await run('day_off sound-offs', sb.from('guard_soundoffs').upsert(dayOffGuards.map((g, i) => ({
    id: dayOffId(i + 1), guard_id: g.employeeId, submitted_by: accountOf(g), detachment_id: DETACHMENTS[g.detachment].id,
    shift: 'DS', type: 'day_off', submitted_at: phtIso(today, `06:${String(31 + i * 7)}`),
  })), { onConflict: 'id' }))
}

export async function revert({ sb, run }) {
  await run('detachment_supervisor_allowance', sb.from('detachment_supervisor_allowance').delete().in('id', ALLOWANCE.map((a) => allowanceId(a.n))))
  await run('day_off sound-offs', sb.from('guard_soundoffs').delete().in('id', [1, 2, 3].map(dayOffId)))
  await run('employee_document_records', sb.from('employee_document_records').delete().in('id', DOCS.map((d) => docId(d.n))))
  // The audit trigger logged an event per record; drop those for the same guards (best effort).
  await sb.from('employee_document_events').delete().in('employee_id', [...new Set(DOCS.map((d) => d.guard.employeeId))])
  await run('license_expiry_date', sb.from('employees').update({ license_expiry_date: null }).eq('id', DOCS[0].guard.employeeId))
  for (const b of BIRTHDAYS) {
    await run('birth_date', sb.from('employees').update({ birth_date: null }).eq('id', b.guard.employeeId))
  }
  await run('awol_notices', sb.from('awol_notices').delete().in('case_id', AWOL_CASES.map((c) => caseId(c.n))))
  await run('awol_cases', sb.from('awol_cases').delete().in('id', AWOL_CASES.map((c) => caseId(c.n))))
  for (const c of AWOL_CASES) {
    await run(`awol status ${c.n}`, sb.from('employees')
      .update({ status: 'on_duty', awol_notice_sequence: 0 }).eq('id', c.guard.employeeId))
  }
}
