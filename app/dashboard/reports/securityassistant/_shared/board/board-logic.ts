// What the Sound-off board filters, counts and writes as text. Pure: no React, no reads, no clock. Statuses are never worked
// out here (lib/soundoff/shift-board.ts does that); this only picks and words them.
import type { DetachmentStatus, SASection } from '../soundoff-page-data'
import type { UirMark } from '../soundoff-board-types'
import { coveredShifts, storeCoverage, type Viewing } from '../shift-coverage'
import { shiftLabel } from '../shift-status'
import type { Duty, ShiftView } from '@/lib/soundoff/shift-board'
import type { GroupRef, MoveTarget } from '@/lib/store-groups/types'
import { UIR_SECTIONS } from '@/lib/uir/sections'

export type BoardClient = 'mcdonalds' | 'planet-sports'
export type ShiftKey = 'LAST' | 'DS' | 'NS'
export type BoardFilter = 'all' | 'needs' | 'full' | 'partial' | 'none' | 'due' | 'uir'

const FILTERS: readonly BoardFilter[] = ['all', 'needs', 'full', 'partial', 'none', 'due', 'uir']
export const parseFilter = (value: string | null | undefined): BoardFilter =>
  FILTERS.find((f) => f === value) ?? 'all'

export const SHIFT_NAME: Record<ShiftKey, string> = { DS: 'Day shift', NS: 'Night shift', LAST: 'Last night' }

/** One store in its place on the page: order is SA > group > store, as the sections come. */
export type BoardStoreEntry = {
  store: DetachmentStatus
  saKey: string
  saName: string
  group: GroupRef | null
  targets: MoveTarget[]
}

export function boardEntries(sections: SASection[]): BoardStoreEntry[] {
  return sections.flatMap((sa) => sa.groups.flatMap(({ group, detachments }) =>
    detachments.map((store) => ({ store, saKey: sa.saKey, saName: sa.saName, group, targets: sa.targets }))))
}

/** Last night is drawn when there is something to say about it. */
export function showsLastNight(view: ShiftView | null): view is ShiftView {
  return !!view && view.status !== 'closed' && (view.status !== 'na' || view.duties.length > 0 || view.findings.length > 0)
}

/** A night column is drawn only when a night post or a night sound-off exists somewhere. */
export function hasNightShift(entries: BoardStoreEntry[]): boolean {
  return entries.some(({ store }) => store.nsShift.status !== 'na' || store.nsShift.duties.length > 0 || store.nsShift.findings.length > 0)
}

/** A store's shifts in the order a card draws them: the one running now first, then day, night, last night. */
export function storeShifts(store: DetachmentStatus, night = true): { key: ShiftKey; view: ShiftView }[] {
  const list: { key: ShiftKey; view: ShiftView }[] = [{ key: 'DS', view: store.dsShift }]
  if (night) list.push({ key: 'NS', view: store.nsShift })
  if (showsLastNight(store.lastNight)) list.push({ key: 'LAST', view: store.lastNight })
  return list.sort((a, b) => Number(b.view.running) - Number(a.view.running))
}

// ── Incident reports ────────────────────────────────────────────────────────

export const dutyKey = (duty: Duty) => duty.startId ?? duty.endId ?? duty.unmatchedStaffEndId ?? `${duty.guardId}:${duty.workDate}`

export type UirLine = { text: string; tone: 'quiet' | 'ok' | 'warning'; short: boolean }

/** What a guard's line says about his reports; null = nothing. Only a store known to owe reports ever warns. */
export function uirLine(mark: UirMark, over: boolean): UirLine | null {
  const { count, needed, owed } = mark
  // A count that could not be read is never "No UIR".
  if (count === null) return owed === true ? { text: 'Could not check UIR', tone: 'quiet', short: false } : null
  const some = `${count} UIR${count === 1 ? '' : 's'}`
  if (count >= needed) return { text: some, tone: 'ok', short: false }
  if (owed !== true) return count > 0 ? { text: some, tone: 'quiet', short: false } : null
  if (!over) return { text: `UIR ${count} of ${needed} so far`, tone: 'quiet', short: false }
  return { text: count === 0 ? 'No UIR' : some, tone: 'warning', short: true }
}

function dutyOver(view: ShiftView, duty: Duty): boolean {
  return !!duty.end || !!duty.endId || duty.endedElsewhere || view.status === 'no_end'
    || view.findings.some((f) => f.kind === 'no_end_here')
}

export type UirLines = Map<string, UirLine & { mark: UirMark; guardId: string }>

/**
 * The mark of each duty line that carries one, by `dutyKey`. Reports count per guard and date, so a guard with two duties of
 * one date is marked once: on the duty still open, else on his first. He is "over" only when all of them are.
 */
export function uirLines(entries: BoardStoreEntry[], marks: Record<string, UirMark>): UirLines {
  const byGuardDay = new Map<string, { key: string; guardId: string; over: boolean; mark: UirMark }[]>()
  for (const { store } of entries) {
    for (const { view } of storeShifts(store)) {
      for (const duty of view.duties) {
        const key = dutyKey(duty)
        const mark = marks[key]
        if (!mark) continue
        const id = `${duty.guardId}|${mark.date}`
        const list = byGuardDay.get(id) ?? []
        list.push({ key, guardId: duty.guardId, over: dutyOver(view, duty), mark })
        byGuardDay.set(id, list)
      }
    }
  }
  const out: UirLines = new Map()
  for (const duties of byGuardDay.values()) {
    const carrier = duties.find((d) => !d.over) ?? duties[0]
    const line = uirLine(carrier.mark, duties.every((d) => d.over))
    if (line) out.set(carrier.key, { ...line, mark: carrier.mark, guardId: carrier.guardId })
  }
  return out
}

/** The client's own UIR queue, with the params it reads. `store` is the post's id. No `to`: a report is filed on or after its
 *  incident date and approved after that, so all that was counted is listed however late; later reports show too. */
export function uirQueueHref(client: BoardClient, storeId: string, date: string): string {
  const params = new URLSearchParams({ store: storeId, from: date })
  return `${UIR_SECTIONS[client].basePath}?${params.toString()}`
}

// ── Filters, counts, search ─────────────────────────────────────────────────

/** The shifts a filter picks out at one store. A store is listed when this is not empty. */
export function matchingShifts(store: DetachmentStatus, filter: BoardFilter, viewing: Viewing, uir: UirLines): ShiftKey[] {
  const shifts = storeShifts(store)
  switch (filter) {
    case 'all': return shifts.map((s) => s.key)
    case 'needs': return shifts.filter((s) => s.view.needsAction).map((s) => s.key)
    case 'due': return shifts.filter((s) => s.view.status === 'due').map((s) => s.key)
    case 'uir': return shifts.filter((s) => s.view.duties.some((d) => uir.get(dutyKey(d))?.short)).map((s) => s.key)
    default: {
      if (storeCoverage(store, viewing).state !== filter) return []
      const counted = coveredShifts(store, viewing)
      return shifts.filter((s) => counted.includes(s.view)).map((s) => s.key)
    }
  }
}

export type ListedStore = BoardStoreEntry & { match: ShiftKey[] }

/** The one function behind both a tile's number and the list it opens. */
export function filterStores(entries: BoardStoreEntry[], filter: BoardFilter, viewing: Viewing, uir: UirLines): ListedStore[] {
  return entries.flatMap((entry) => {
    const match = matchingShifts(entry.store, filter, viewing, uir)
    return filter === 'all' || match.length > 0 ? [{ ...entry, match }] : []
  })
}

/** "Now" holds a store with a matching shift not over yet; "Earlier" the rest. */
export function splitNowEarlier(listed: ListedStore[]): { now: ListedStore[]; earlier: ListedStore[] } {
  const isNow = (entry: ListedStore) => storeShifts(entry.store).some((s) => entry.match.includes(s.key) && !s.view.over)
  return { now: listed.filter(isNow), earlier: listed.filter((e) => !isNow(e)) }
}

/** Store name, or a guard named on it: on a duty, a day off or the on-duty list. */
export function matchesSearch(store: DetachmentStatus, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const names = [
    store.name,
    ...store.onDutyGuards.map((g) => g.name),
    ...storeShifts(store).flatMap(({ view }) => [...view.duties.map((d) => d.guardName), ...view.dayOffNames]),
  ]
  return names.some((n) => n.toLowerCase().includes(q))
}

export const needActionText = (n: number) => `${n} ${n === 1 ? 'store needs' : 'stores need'} action`

/** "Copy list": one line per store on screen with what is missing. Names of stores only, never a guard or a number. */
export function copyListText(listed: ListedStore[]): string {
  return listed.map(({ store, match }) => {
    const parts = storeShifts(store)
      .filter((s) => match.includes(s.key))
      .map(({ key, view }) => `${SHIFT_NAME[key]}, ${shiftLabel(view.status, view)}`)
    return `${store.name}: ${parts.join('; ')}`
  }).join('\n')
}
