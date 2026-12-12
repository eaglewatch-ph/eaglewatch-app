// lib/sa-payroll/day-fingerprint.ts
//
// Per-day fingerprint for the SA payroll day reviews: what an admin looked at when they ticked one day.
// sha256 of canonical JSON [DAY_FINGERPRINT_VERSION, workDate, canon(slice), canon(visits)], reusing canon() from ledger-fingerprint.ts
// (identity keys id / dtrEntryId / deepLink and display-only keys dropped, ISO instants as epoch ms, arrays sorted).
// v2: a visit's storeName is dropped before hashing (a branch rename is a settings edit, not a change to what the SA filed); storeId is still hashed.
//
// The slice is the LedgerSummary restricted to ONE PHT day (duties / open duties / day-offs / cover-ups by workDate; activities by the PHT
// date of their START, so an activity crossing midnight belongs to its start day) plus per-day totals derived from that slice. The visits
// are the rows the day page shows (inspections, other activities, critical incidents, sound-offs). A 16th/17th next-period filing has a
// workDate outside the period, so it can never enter a day of this period.
//
// Pure: no clock, no I/O. Bump DAY_FINGERPRINT_VERSION whenever the canonical form changes: every stored tick then reads as stale (by design).

import { createHash } from 'node:crypto'
import {
  phtDateOf,
  type ActivitySpan, type CoverUp, type DayOff, type Duty, type LedgerSummary, type OpenDuty,
} from './duty-ledger'
import { canon } from './ledger-fingerprint'

export const DAY_FINGERPRINT_VERSION = 2

export type DayVisitSource = 'sp_mcdo' | 'sp_ps' | 'det_mcdo' | 'det_ps' | 'other_activity' | 'incident' | 'soundoff'

export type DayVisit = {
  source: DayVisitSource
  /** Row id of the source record. NOT part of the hash (canon drops `id`): a delete-and-refile with identical content is not a change. */
  id: string
  /** PHT date the visit belongs to (the START day). */
  workDate: string
  /** detachments.id of the visited store (null for rows with no detachment: other activities, incidents, sound-offs). KEPT IN the day fingerprint:
   *  `canon` drops only `id` / `dtrEntryId` / `deepLink` / `scopeKey` / `pairableOpenIdx` / `onDutyNow` and `storeId` is none of them, so a visit re-pointed to
   *  another store makes the tick stale. The PERIOD fingerprint is untouched (it hashes the LedgerSummary, which carries no DayVisit). */
  storeId: string | null
  /** detachments.name (display only; never a matching key). NOT hashed (v2): `canonicalDay` omits it, so renaming a store does not make a tick stale. */
  storeName: string | null
  /** SP inspections only. */
  guardName: string | null
  /** SP inspections only: true when arrivedAt/departedAt are the TYPED visit span (a dated row, #1638). Set ONLY then and OMITTED on every other
   *  row, so rows that existed before dated visits hash exactly as they did (canon would otherwise emit the key). */
  typedSpan?: true
  /** ISO instant. */
  arrivedAt: string | null
  /** ISO instant. */
  departedAt: string | null
  travelMins: number | null
  spentMins: number | null
  /** Named boolean checks (uniform / logbook / CP / travel path ...). */
  checks: Record<string, boolean | null>
  /** Numeric ratings shown on the page (SP inspections); {} elsewhere. */
  ratings: Record<string, number | null>
  findings: string | null
  /** Category / risk / sound-off "start · on_duty · DS"; null for inspections. */
  label: string | null
}

export type DaySlice = {
  workDate: string
  duties: Duty[]
  openDuties: OpenDuty[]
  dayOffs: DayOff[]
  coverUps: CoverUp[]
  activities: ActivitySpan[]
  totals: {
    dutyMins: number; regularMins: number; otMins: number; activeMins: number; idleMins: number
    bucketMins: { mcdo: number; operation: number; admin: number }
    coverupHours: number
  }
}

const sum = <T,>(xs: T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0)

export function sliceLedgerForDay(summary: LedgerSummary, workDate: string): DaySlice {
  const duties = summary.duties.filter((d) => d.workDate === workDate)
  const coverUps = summary.coverUps.filter((c) => c.workDate === workDate)
  const activities = summary.activities.filter((a) => phtDateOf(a.startAt) === workDate)
  const bucket = (b: ActivitySpan['bucket']) => sum(activities.filter((a) => a.bucket === b), (a) => a.mins)
  return {
    workDate,
    duties,
    openDuties: summary.openDuties.filter((o) => o.workDate === workDate),
    dayOffs: summary.dayOffs.filter((o) => o.workDate === workDate),
    coverUps,
    activities,
    totals: {
      dutyMins: sum(duties, (d) => d.durationMins),
      regularMins: sum(duties, (d) => d.regularMins),
      otMins: sum(duties, (d) => d.otMins),
      activeMins: sum(duties, (d) => d.activeMins),
      idleMins: sum(duties, (d) => d.idleMins),
      bucketMins: { mcdo: bucket('mcdo'), operation: bucket('operation'), admin: bucket('admin') },
      coverupHours: sum(coverUps, (c) => c.hours),
    },
  }
}

export function canonicalDay(summary: LedgerSummary, visits: DayVisit[], workDate: string): string {
  return JSON.stringify([DAY_FINGERPRINT_VERSION, workDate, canon(sliceLedgerForDay(summary, workDate)), canon(visits.map(({ storeName: _storeName, ...hashed }) => hashed))])
}

export function fingerprintDay(summary: LedgerSummary, visits: DayVisit[], workDate: string): string {
  return createHash('sha256').update(canonicalDay(summary, visits, workDate)).digest('hex')
}
