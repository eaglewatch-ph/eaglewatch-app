// lib/sa-payroll/planned-vs-actual.ts
//
// Pure comparison of an SA's CURRENTLY assigned stores with the store visits (inspections) actually filed. A visit matches a store by DETACHMENT ID
// (DayVisit.storeId, Task 3), never by name: two assigned stores can share a name, and an unassigned namesake must not look assigned
// (Codex plan review P2). A visit with no store id is always "outside". Names are display only.
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import type { AssignedStore } from '@/lib/sa-payroll/assigned-stores'

export const INSPECTION_SOURCES: ReadonlySet<string> = new Set(['sp_mcdo', 'sp_ps', 'det_mcdo', 'det_ps'])
export function isInspection(v: Pick<DayVisit, 'source'>): boolean {
  return INSPECTION_SOURCES.has(v.source)
}

export type PlannedRow = { detachmentId: string; name: string; visited: boolean; visitCount: number; arrivals: string[] }
export type PlannedVsActual = { planned: PlannedRow[]; outside: DayVisit[] }

// By instant (not string: Z and +00:00 spell one moment differently), unparseable / missing arrivals last, then id - the order day-data.ts sorts a day's visits in.
const arrivalMs = (v: DayVisit) => Date.parse(v.arrivedAt ?? '') || Infinity
const byArrival = (a: DayVisit, b: DayVisit) => (arrivalMs(a) === arrivalMs(b) ? 0 : arrivalMs(a) < arrivalMs(b) ? -1 : 1) || a.id.localeCompare(b.id)

export function plannedVsActual(stores: AssignedStore[], visits: DayVisit[]): PlannedVsActual {
  const insp = visits.filter(isInspection).sort(byArrival)
  const assigned = new Set(stores.map((s) => s.detachmentId))
  const planned = stores.map((s) => {
    const mine = insp.filter((v) => v.storeId === s.detachmentId)
    return {
      detachmentId: s.detachmentId, name: s.name, visited: mine.length > 0, visitCount: mine.length,
      arrivals: mine.map((v) => v.arrivedAt).filter((t): t is string => t !== null),
    }
  })
  const outside = insp.filter((v) => v.storeId === null || !assigned.has(v.storeId))
  return { planned, outside }
}

export type PeriodStoreRow = { detachmentId: string; name: string; visitDays: number; visits: number; lastVisitDate: string | null }
export type PeriodStores = { rows: PeriodStoreRow[]; outsideVisits: number }

export function periodStoreVisits(stores: AssignedStore[], byDay: Map<string, DayVisit[]>): PeriodStores {
  const days = [...byDay.keys()].sort()
  const rows = stores.map((s) => ({ detachmentId: s.detachmentId, name: s.name, visitDays: 0, visits: 0, lastVisitDate: null as string | null }))
  const byId = new Map(rows.map((r) => [r.detachmentId, r]))
  let outsideVisits = 0
  for (const day of days) {
    const seenToday = new Set<string>()
    for (const v of (byDay.get(day) ?? []).filter(isInspection)) {
      const row = v.storeId === null ? undefined : byId.get(v.storeId)
      if (!row) { outsideVisits++; continue }
      row.visits++
      row.lastVisitDate = day
      seenToday.add(row.detachmentId)
    }
    // distinct visit days: a day counts once per store that had a visit that day
    for (const id of seenToday) byId.get(id)!.visitDays++
  }
  return { rows, outsideVisits }
}
