// scripts/guides/world/licences.mjs
//
// What the Supervisors Portal's 201 Files → Expiring Docs → Licences list reads (lib/doc201/licence-list.ts →
// doc201_licence_due_rows / doc201_licence_no_date_rows): the guards' security-licence expiry dates. Not a story
// section: every date is "N days from today", so it works on any day.
//
// Every guard of the world gets a date well in the future (75+ days out, so the 30-day views stay clear of them) except
// the few below, which are the examples the guide's Licences section talks about:
//   expired               hv[11]   18 days ago   (one of the three guards the Movements & Requests chip counts as "expired 201 files": the
//                                                  count stays 3, as world/home.mjs and mr-overview.png say) the red "Expired — should be off duty" tag
//   expiring soon         hv[5]     4 days       the same guard and date world/home.mjs gives the Expiring Docs card
//   expiring in 30 days   lake[0]  21 days
//   renewal in review     bay[1]    3 days ago   a pending renewal submission + the record's marker (the "Renewal in review" tag;
//                                                  the list hides these unless "Include renewals in review" is ticked)
//   no licence date       hv[8], lake[6], bay[3]   the "No licence date" window (guards only)
//
// Names are the guide world's own (guide-world.mjs); nothing here is invented anew. The renewal's file_path points at
// no stored file: nothing in these figures opens it.
//
// Revert: clears every date this seeds (the whole guard roster; base never sets one), then removes the renewal
// record and submission. world/home.mjs gives hv[5] the same date: seed licences after home (the order in
// seed-guide-world.mjs) and revert in reverse, and the two never disagree.

import { GUARDS, GUIDE_ADMIN, addDays, guardsAt, guideId } from '../guide-world.mjs'

const hv = guardsAt('harborview')
const lake = guardsAt('lakeside')
const bay = guardsAt('bayfront')

/** The named examples, by days from today (negative = already expired). */
export const EXAMPLES = {
  expired: { guard: hv[11], days: -18 },
  expiringSoon: { guard: hv[5], days: 4 },
  expiringMonth: { guard: lake[0], days: 21 },
  inReview: { guard: bay[1], days: -3 },
}
/** Guards left with no licence date. */
export const NO_DATE_GUARDS = [hv[8], lake[6], bay[3]]

export const SUBMISSION_ID = guideId('b5a0', 1)
export const RECORD_ID = guideId('b5a1', 1)

/** Days from today a guard's licence expires: the example's, or a spread of 75–714 days for everyone else (null = none). */
export function licenceDays(guard) {
  if (NO_DATE_GUARDS.includes(guard)) return null
  const example = Object.values(EXAMPLES).find((e) => e.guard === guard)
  if (example) return example.days
  return 75 + ((GUARDS.indexOf(guard) * 53) % 640)
}

export async function seed({ sb, run, today }) {
  // One update per distinct date keeps this to a handful of calls.
  const byDate = new Map()
  for (const g of GUARDS) {
    const days = licenceDays(g)
    const date = days == null ? null : addDays(today, days)
    byDate.set(date, [...(byDate.get(date) ?? []), g.employeeId])
  }
  for (const [date, ids] of byDate) {
    await run('license_expiry_date', sb.from('employees').update({ license_expiry_date: date }).in('id', ids))
  }

  // The renewal in review: a pending submission (what HR approves) and the record's marker pointing at it.
  const { data: type, error: typeErr } = await sb.from('document_types').select('id').eq('key', 'security_license').single()
  if (typeErr) throw new Error(`[guides] licences: no security_license document type: ${typeErr.message}`)
  const guard = EXAMPLES.inReview.guard
  const expiry = addDays(today, EXAMPLES.inReview.days)
  await run('doc201_renewal_submissions', sb.from('doc201_renewal_submissions').upsert([{
    id: SUBMISSION_ID, employee_id: guard.employeeId, document_type_id: type.id, status: 'pending',
    old_expiry: expiry, proposed_expiry: addDays(today, 2 * 365 + EXAMPLES.inReview.days),
    file_path: 'guide-world/licence-renewal-1.jpg', file_name: 'licence-renewal-1.jpg',
    mime_type: 'image/jpeg', submitted_by: GUIDE_ADMIN.userId,
    submitted_at: new Date(`${addDays(today, -1)}T01:00:00+08:00`).toISOString(),
  }], { onConflict: 'id' }))
  await run('employee_document_records', sb.from('employee_document_records').upsert([{
    id: RECORD_ID, employee_id: guard.employeeId, document_type_id: type.id,
    issue_date: addDays(today, EXAMPLES.inReview.days - 2 * 365), expiry_date: expiry,
    pending_renewal_id: SUBMISSION_ID,
  }], { onConflict: 'id' }))
}

export async function revert({ sb, run }) {
  await run('employee_document_records', sb.from('employee_document_records').delete().eq('id', RECORD_ID))
  // The audit trigger logged an event per record; drop those for the guard (best effort), as world/home.mjs does.
  await sb.from('employee_document_events').delete().eq('employee_id', EXAMPLES.inReview.guard.employeeId)
  await run('doc201_renewal_submissions', sb.from('doc201_renewal_submissions').delete().eq('id', SUBMISSION_ID))
  await run('license_expiry_date', sb.from('employees').update({ license_expiry_date: null }).in('id', GUARDS.map((g) => g.employeeId)))
}
