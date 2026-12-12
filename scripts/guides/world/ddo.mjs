// scripts/guides/world/ddo.mjs
//
// What /dashboard/supervisors-portal/ddo reads: Duty Detail Orders
// (detachment_ddos) for the three guide detachments over the current and the
// previous calendar month, and the regeneration-request panel's rows
// (ddo_regen_requests).
//
// The status pills are not stored — lib/ddo/records.ts derives them: the newest
// non-voided order per (detachment, period) is Current, an older non-voided one
// for the same period is Superseded, a voided one is Voided. So Harborview's
// current month holds three orders: one issued 6 days ago (now Superseded), one
// issued 4 days ago and voided (the pill's tooltip carries the reason), and
// the regenerated one issued 2 days ago (Current). Everything else is a plain
// Current order. Newest-generated first, the first rows on screen therefore
// read Current, Voided, Superseded, then a Current for each of the other sites.
//
// ddo_no follows the app's `{issuedDate}-{seq}` form. Bayfront has an open
// "roster changed" request (its panel chip reads "Requested ✓"); the other two
// sites show the Request regeneration button. One older request is already
// resolved, which the panel ignores. The roster snapshot is left empty: the
// list does not read it, and these rows are never opened in a figure.

import { DETACHMENTS, GUIDE_ADMIN, GUIDE_SUPERVISOR, addDays, guideId } from '../guide-world.mjs'

const hq = DETACHMENTS.harborview
const lake = DETACHMENTS.lakeside
const bay = DETACHMENTS.bayfront

const ddoId = (n) => guideId('b3d0', n)
const regenId = (n) => guideId('b3e0', n)
const REGEN_IDS = [1, 2].map(regenId)

const LONG = { month: 'long', day: '2-digit', year: 'numeric', timeZone: 'UTC' }

/** The calendar month `monthsBack` before the one containing `day`, as the app's period. */
function period(day, monthsBack) {
  const [y, m] = day.split('-').map(Number)
  const first = new Date(Date.UTC(y, m - 1 - monthsBack, 1, 12))
  const last = new Date(Date.UTC(y, m - monthsBack, 0, 12))
  const f = (d) => d.toLocaleDateString('en-US', LONG)
  return { start: first.toISOString().slice(0, 10), end: last.toISOString().slice(0, 10), label: `${f(first)} to ${f(last)}` }
}

function ddoRows(today) {
  const cur = period(today, 0)
  const prev = period(today, 1)
  const mk = (n, det, per, issuedAgo, guards, extra = {}) => {
    const issued = addDays(today, -issuedAgo)
    return {
      id: ddoId(n), detachment_id: det.id, ddo_no: `${issued}-1`, issued_date: issued,
      period_start: per.start, period_end: per.end, period_label: per.label,
      shift_hours: 12, guard_count: guards, snapshot: {},
      generated_by: GUIDE_ADMIN.userId, generated_at: `${issued}T09:30:00+08:00`,
      voided_at: null, voided_by: null, void_reason: null,
      ...extra,
    }
  }
  return [
    mk(1, hq, cur, 2, 41),
    mk(2, hq, cur, 4, 40, {
      voided_at: `${addDays(today, -3)}T10:15:00+08:00`, voided_by: GUIDE_ADMIN.userId,
      void_reason: 'Issued against the old roster — replaced by the regenerated order.',
    }),
    mk(3, hq, cur, 6, 39),
    mk(4, hq, prev, 44, 39),
    mk(5, lake, cur, 8, 9),
    mk(6, lake, prev, 42, 9),
    mk(7, bay, cur, 7, 6),
    mk(8, bay, prev, 41, 6),
  ]
}

export async function seed({ sb, run, today }) {
  await run('detachment_ddos', sb.from('detachment_ddos').upsert(ddoRows(today), { onConflict: 'id' }))
  await run('ddo_regen_requests', sb.from('ddo_regen_requests').upsert([
    {
      id: regenId(1), detachment_id: bay.id, requested_by: GUIDE_SUPERVISOR.userId, status: 'open',
      reason: 'Two guards transferred in this week, so the roster on the current order is out of date.',
      created_at: new Date(Date.now() - 20 * 3_600_000).toISOString(),
    },
    {
      id: regenId(2), detachment_id: hq.id, requested_by: GUIDE_SUPERVISOR.userId, status: 'resolved',
      reason: 'A reliever replaced one of the night-shift guards.',
      resolved_by: GUIDE_ADMIN.userId, resolved_at: `${addDays(today, -3)}T09:30:00+08:00`,
      created_at: `${addDays(today, -6)}T14:00:00+08:00`,
    },
  ], { onConflict: 'id' }))
}

export async function revert({ sb, run }) {
  await run('ddo_regen_requests', sb.from('ddo_regen_requests').delete().in('id', REGEN_IDS))
  await run('detachment_ddos', sb.from('detachment_ddos').delete().in('id', Array.from({ length: 8 }, (_, i) => ddoId(i + 1))))
}
