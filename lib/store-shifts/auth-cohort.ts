// lib/store-shifts/auth-cohort.ts
//
// Which stores an "authorized as of <date>" view covers. Today = today's
// operational list (non-terminated) — the as-of view and the live parts of the
// Dashboard can never disagree on "today". A past date = the stores open on it:
// detachments.start_date / end_date (end_date = last day served, inclusive — same
// as IDOF end_date and the Demand page).
//
// Two kinds of store are left out of a past date and counted, so the page can say so:
//   - a terminated store with no end_date can't be placed in time; it is counted
//     (undatedClosed) when the ledger still authorizes it on the date;
//   - a store whose recorded closed period (detachment_closures: it was reactivated
//     as "reopened on <date>") contains the date; it is counted under closedPeriod
//     — likewise ONLY when the ledger authorizes it on the date, so the footnote
//     counts stores that were missing from the figures, not stores that had nothing
//     to show anyway. Either way the store is left out of `stores`.
// Pure.
import type { IdofEntry } from '@/types/master-lists'
import { authorizedGdsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

export interface CohortDetachment { id: string; status: string; start_date: string | null; end_date: string | null }

export interface AuthCohort<T> {
  stores: T[]
  /** detachment id → end_date, for cohort stores whose status is now 'terminated' */
  closedOnById: Map<string, string>
  /** terminated stores with NO end_date whose permanent authorization on the date is > 0 — left out, counted */
  undatedClosed: number
  /** stores left out because the date falls inside one of their recorded closed periods (they reopened later) AND the ledger authorized them on the date */
  closedPeriod: number
}

/** A recorded closed period, both ends inclusive (closed_from = first closed day, closed_to = last closed day). */
export interface ClosurePeriod { closed_from: string; closed_to: string }

const TERMINATED = 'terminated'

export function selectAuthCohort<T extends CohortDetachment>(
  dets: T[],
  asOf: string,
  today: string,
  idofsByDet: Map<string, IdofEntry[]>,
  closuresByDet: Map<string, ClosurePeriod[]> = new Map(),
): AuthCohort<T> {
  if (asOf === today) {
    return { stores: dets.filter((d) => d.status !== TERMINATED), closedOnById: new Map(), undatedClosed: 0, closedPeriod: 0 }
  }
  const stores: T[] = []
  const closedOnById = new Map<string, string>()
  let undatedClosed = 0
  let closedPeriod = 0
  // Same expression for both footnote counts: did the ledger authorize this store on the date?
  const authorizedOnDate = (id: string) => {
    const idofs = idofsByDet.get(id) ?? []
    return authorizedGdsForDate(idofs, asOf, 'day') + authorizedGdsForDate(idofs, asOf, 'night') > 0
  }
  for (const d of dets) {
    if (d.status === TERMINATED && !d.end_date) {
      if (authorizedOnDate(d.id)) undatedClosed += 1
      continue
    }
    // Inside a recorded closed period the store was shut: leave it out (counted only if it was authorized then) and
    // count it once (before the start / end checks, so a terminated store with both a closure and an end_date is
    // never counted twice).
    if ((closuresByDet.get(d.id) ?? []).some((c) => asOf >= c.closed_from && asOf <= c.closed_to)) {
      if (authorizedOnDate(d.id)) closedPeriod += 1
      continue
    }
    if (d.start_date && asOf < d.start_date) continue
    if (d.end_date && asOf > d.end_date) continue
    stores.push(d)
    if (d.status === TERMINATED && d.end_date) closedOnById.set(d.id, d.end_date)
  }
  return { stores, closedOnById, undatedClosed, closedPeriod }
}
