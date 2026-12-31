// The sound-off board's statuses: one rule set, judged per SHIFT (store + work date + DS/NS), never per calendar day.
// Pure: no reads and no clock (`nowMs` is an argument).
//
//   • A duty is one Start with the End that closes it, paired by the database's rule (closedStartAt, SQL soundoff_work_date).
//     Starts and Ends filed at stores outside the list (`elsewhere`) pair too, but never become a duty or show a time.
//   • A shift's window is [start, end) on its OWN date; an end at or before the start means it ends the next day. Only the
//     store's SAVED hours count, and only for today and yesterday: an older date makes no time claim.
//   • A night Start filed after midnight, before the previous night's window ends, shows under that previous night.

import { anchorAt, closedStartAt, parseMicros, type StartEndRow } from '@/lib/soundoff/edit-lock'
import { LATE_GRACE_MINUTES } from '@/lib/dmc/cell-compliance'
import { addDaysPHT, isNoonPhtAnchor, phtDateOf, phtLocalToIso } from '@/lib/datetime/pht'

export type ShiftCode = 'DS' | 'NS'

export type BoardRow = {
  id: string
  guardId: string
  guardName: string
  storeId: string
  type: 'start' | 'end' | 'day_off'
  shift: ShiftCode | null
  submittedAt: string
  hoursRendered: number | null
  filedOnBehalf: boolean
}

/** A Start or End of one of the same guards at a store outside the list: it takes part in the pairing only. */
export type ElsewhereRow = { id: string; guardId: string; type: 'start' | 'end'; submittedAt: string }

/** "HH:MM" or "HH:MM:SS". */
export type ShiftHours = { start: string; end: string }

export type BoardStore = {
  id: string
  /** The saved duty hours; null = none saved. */
  hours: Record<ShiftCode, ShiftHours | null>
  /** Guards required on the viewed date. */
  required: Record<ShiftCode, number>
  /** Guards required on the day before it. */
  prevRequired: Record<ShiftCode, number>
  served: boolean
  prevServed: boolean
}

export type ShiftStatus =
  | 'na' | 'reported_no_post' | 'closed' | 'hours_not_set' | 'due' | 'on_duty' | 'partial_on_duty' | 'ended_near'
  | 'ended_time_unknown' | 'reliever_needed' | 'ended_early' | 'no_start' | 'no_reliever' | 'start_missing'
  | 'short_reported' | 'short_at_end' | 'end_pending' | 'no_end' | 'covered_by_day' | 'completed' | 'end_unchecked'

/** What a Start or an End shows. */
export type Filing = {
  /** The time to show; null = not known (staff filed it at the noon date stamp). */
  at: string | null
  /** A time worked out by staff rather than pressed by the guard. */
  about: boolean
  byStaff: boolean
  filedLate: boolean
  claimedHours: number | null
}

export type Duty = {
  guardId: string
  guardName: string
  /** The database's work date for this duty (what the review card opens). */
  workDate: string
  startId: string | null
  endId: string | null
  /** A staff End at this store, shift and date that no Start was matched to. */
  unmatchedStaffEndId: string | null
  start: Filing | null
  end: Filing | null
  /** The End that closes this Start was filed at a store outside the list. */
  endedElsewhere: boolean
}

export type Finding =
  | { kind: 'also'; status: ShiftStatus }
  | { kind: 'claims'; guard: string; hours: number }
  | { kind: 'end_filed_late'; guard: string; at: string; hours: number | null }
  | { kind: 'end_as_filed'; guard: string; at: string; hours: number | null }
  | { kind: 'time_unknown'; guard: string; hours: number | null }
  | { kind: 'staff_must_end'; guard: string }
  | { kind: 'staff_end_unmatched'; guard: string; hours: number | null }
  | { kind: 'started_late'; guard: string; minutes: number }
  | { kind: 'left_early'; guard: string; minutes: number; about: boolean }
  | { kind: 'earlier_open'; guard: string }
  | { kind: 'day_guard_until'; at: string }
  | { kind: 'day_guard_on' }
  | { kind: 'day_guard_posts'; posts: number }
  | { kind: 'no_end_here' }
  | { kind: 'day_off'; names: string[] }
  | { kind: 'closes_other_store'; guard: string }
  | { kind: 'ended_other_store'; guard: string }

export type ShiftView = {
  status: ShiftStatus
  required: number
  /** Distinct guards with an open duty on this shift. */
  have: number
  /** Distinct guards who filed a Start or an End for this shift. */
  reported: number
  /** Distinct guards still there 60 minutes before the shift's end. */
  atEnd: number
  /** Night posts empty at the end that a day guard filled by staying; 0 while the shift runs. */
  coveredByDay: number
  over: boolean
  running: boolean
  needsAction: boolean
  /** "Due 7:00 PM" = the shift's start; "Ended 6:15 PM" = the last leaving time. */
  at: string | null
  findings: Finding[]
  duties: Duty[]
  dayOffNames: string[]
  /** The day-off rows those names come from, in the same order: two guards can share a name. */
  dayOffIds: string[]
}

export type StoreBoard = { lastNight: ShiftView | null; day: ShiftView; night: ShiftView }

export type ShiftBoard = {
  stores: Map<string, StoreBoard>
  /** The next moment a status changes by time alone (epoch ms); null = none for this date. */
  nextChangeAt: number | null
}

/** Guards whose side read failed: their unmatched Ends / open Starts cannot be judged. */
export type Unchecked = { ends: ReadonlySet<string>; starts: ReadonlySet<string> }

export type ShiftBoardInput = {
  date: string
  nowMs: number
  stores: BoardStore[]
  rows: BoardRow[]
  elsewhere?: ElsewhereRow[]
  unchecked?: Unchecked
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const GRACE_MS = LATE_GRACE_MINUTES * MINUTE
/** An End filed this long after the SHIFT's end does not say when the guard left, and an open duty stops being "End pending". */
const LATE_END_MS = 2 * HOUR
/** A guard who left this close to the shift's end counts as having stayed to the end. */
const NEAR_END_MS = 60 * MINUTE
/** With no hours saved, an open duty reads "No End" this long after its Start. */
const NO_HOURS_OPEN_MS = 24 * HOUR
/** On a date too old for time claims, a day guard claiming this much covered the night. */
const COVER_CLAIM_HOURS = 20

const NEEDS_ACTION = new Set<ShiftStatus>([
  'no_start', 'reliever_needed', 'no_reliever', 'ended_early', 'ended_time_unknown', 'start_missing', 'no_end',
  'short_reported', 'short_at_end',
])

type Window = { s: number; e: number }
type PairedDuty = {
  guardId: string
  guardName: string
  storeId: string
  shift: ShiftCode
  /** The date the duty shows under. */
  date: string
  workDate: string
  /** The closed Start's id, also for a second End that pairs to the same Start (`start` is then null). */
  startId: string | null
  start: BoardRow | null
  end: BoardRow | null
  staffEnd: BoardRow | null
  endedElsewhere: boolean
}

const msOf = (row: BoardRow) => Date.parse(row.submittedAt)
const instant = (date: string, time: string) => Date.parse(phtLocalToIso(`${date}T${time.slice(0, 5)}`) ?? '')
const isoOf = (ms: number) => new Date(ms).toISOString()
const isStaff = (row: BoardRow) => row.filedOnBehalf || isNoonPhtAnchor(row.submittedAt)
const timeKnown = (row: BoardRow) => !isNoonPhtAnchor(row.submittedAt)

function windowOf(date: string, hours: ShiftHours | null): Window | null {
  if (!hours) return null
  const s = instant(date, hours.start)
  let e = instant(date, hours.end)
  if (e <= s) e = instant(addDaysPHT(date, 1), hours.end)
  return Number.isNaN(s) || Number.isNaN(e) ? null : { s, e }
}

function boardDate(row: BoardRow, shift: ShiftCode, store: BoardStore | undefined): string {
  const own = phtDateOf(row.submittedAt)
  if (row.type !== 'start' || shift !== 'NS') return own
  const prev = addDaysPHT(own, -1)
  const night = windowOf(prev, store?.hours.NS ?? null)
  return night && msOf(row) < night.e ? prev : own
}

type Pairing = {
  duties: PairedDuty[]
  /** An End here that closes a Start outside the list, under that Start's work date: no duty, only the guard's name. */
  closesElsewhere: Pick<PairedDuty, 'storeId' | 'date' | 'shift' | 'guardName'>[]
  /** "guard|date" for every work date a Start or End belongs to (an End: that of the Start it closes). */
  worked: Set<string>
}

function pairDuties(rows: BoardRow[], stores: Map<string, BoardStore>, elsewhere: ElsewhereRow[] = []): Pairing {
  const byGuard = new Map<string, BoardRow[]>()
  const awayByGuard = new Map<string, StartEndRow[]>()
  for (const row of rows) {
    if (row.type === 'day_off') continue
    const list = byGuard.get(row.guardId)
    if (list) list.push(row)
    else byGuard.set(row.guardId, [row])
  }
  for (const r of elsewhere) {
    const list = awayByGuard.get(r.guardId) ?? []
    list.push({ id: r.id, type: r.type, submitted_at: r.submittedAt, detachment_id: null })
    awayByGuard.set(r.guardId, list)
  }

  const duties: PairedDuty[] = []
  const closesElsewhere: Pairing['closesElsewhere'] = []
  const worked = new Set<string>()
  for (const guardId of new Set([...byGuard.keys(), ...awayByGuard.keys()])) {
    const list = byGuard.get(guardId) ?? []
    const away = awayByGuard.get(guardId) ?? []
    list.sort((a, b) => ((parseMicros(a.submittedAt) ?? 0) - (parseMicros(b.submittedAt) ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    // The rows of the list first, at their own indexes; the outside ones only take part in the pairing.
    const pairRows: StartEndRow[] = [...list.map((r) => ({ id: r.id, type: r.type, submitted_at: r.submittedAt, detachment_id: r.storeId })), ...away]
    const awayIds = new Set(away.map((r) => r.id))
    const byId = new Map(list.map((r) => [r.id, r]))
    pairRows.forEach((_, i) => worked.add(`${guardId}|${anchorAt(pairRows, i).workDate}`))

    const started = new Map<string, PairedDuty>()
    for (const row of list) {
      if (row.type !== 'start') continue
      const shift = row.shift ?? 'DS'
      started.set(row.id, {
        guardId: row.guardId, guardName: row.guardName, storeId: row.storeId, shift,
        date: boardDate(row, shift, stores.get(row.storeId)), workDate: phtDateOf(row.submittedAt),
        startId: row.id, start: row, end: null, staffEnd: null, endedElsewhere: false,
      })
    }

    const orphans: PairedDuty[] = []
    const extra: PairedDuty[] = []
    list.forEach((row, i) => {
      if (row.type !== 'end') return
      const startRow = closedStartAt(pairRows, i)
      if (startRow && awayIds.has(startRow.id)) {
        closesElsewhere.push({ storeId: row.storeId, shift: row.shift ?? 'DS', date: phtDateOf(startRow.submitted_at), guardName: row.guardName })
        return
      }
      const duty = startRow ? started.get(startRow.id) : undefined
      if (duty && !duty.end) { duty.end = row; return }
      // A second End on the same Start (a tie) is listed under it without the Start repeating.
      if (duty) { extra.push({ ...duty, start: null, end: row, staffEnd: null }); return }
      const date = phtDateOf(row.submittedAt)
      orphans.push({
        guardId: row.guardId, guardName: byId.get(row.id)!.guardName, storeId: row.storeId, shift: row.shift ?? 'DS',
        date, workDate: date, startId: null, start: null, end: row, staffEnd: null, endedElsewhere: false,
      })
    })
    // An End outside the list that closes a Start here: the guard is no longer open, and when they left is not shown.
    pairRows.forEach((row, i) => {
      if (!awayIds.has(row.id)) return
      const startRow = closedStartAt(pairRows, i)
      const duty = startRow ? started.get(startRow.id) : undefined
      if (duty && !duty.end) duty.endedElsewhere = true
    })

    // Staff file a whole duty as a Start and an End at the same noon stamp: the database never pairs a tie, the board does,
    // after every database pair has been taken.
    const same = (a: PairedDuty, b: PairedDuty) => a.storeId === b.storeId && a.shift === b.shift && a.date === b.date
    let left = orphans.filter((orphan) => {
      const end = orphan.end!
      if (!isNoonPhtAnchor(end.submittedAt)) return true
      const duty = [...started.values()].find((d) =>
        !d.end && !d.endedElsewhere && same(d, orphan) && parseMicros(d.start!.submittedAt) === parseMicros(end.submittedAt))
      if (!duty) return true
      duty.end = end
      return false
    })
    // A staff End that matched no Start is a note on that shift's duty, not a second duty with a missing Start.
    left = left.filter((orphan) => {
      if (!isStaff(orphan.end!)) return true
      const mine = [...started.values()].filter((d) => same(d, orphan))
      const duty = mine.find((d) => !d.end && !d.endedElsewhere) ?? mine[0]
      if (!duty) return true
      duty.staffEnd = orphan.end
      return false
    })
    duties.push(...started.values(), ...extra, ...left)
  }
  return { duties: duties.sort((a, b) => msOf(a.start ?? a.end!) - msOf(b.start ?? b.end!)), closesElsewhere, worked }
}

/** The guards whose kept duties the read window alone cannot settle: an End with no Start in it (the loader reads their latest
 *  Start and End before the window) and a Start still open in it (the first Start or End after it). */
export function unsettledGuards(input: Omit<ShiftBoardInput, 'unchecked'>): { unmatchedEnd: string[]; openStart: string[] } {
  const stores = new Map(input.stores.map((s) => [s.id, s]))
  const today = phtDateOf(isoOf(input.nowMs))
  const prev = addDaysPHT(input.date, -1)
  const unmatchedEnd = new Set<string>()
  const openStart = new Set<string>()
  for (const duty of pairDuties(input.rows, stores).duties) {
    const kept = stores.has(duty.storeId)
      && (duty.date === input.date || (input.date === today && duty.date === prev && duty.shift === 'NS'))
    if (!kept) continue
    if (!duty.startId || duty.staffEnd) unmatchedEnd.add(duty.guardId)
    if (duty.start && !duty.end) openStart.add(duty.guardId)
  }
  return { unmatchedEnd: [...unmatchedEnd], openStart: [...openStart] }
}

type Left = { at: number; about: boolean } | null

/** When the guard left, for a closed duty; null = not known. `window` is null where no time claim is made. */
/** Whether the End's stamp is a real clock time. A staff End that closes a noon-stamped Start lands one minute after it (`claimedMicros` in
 *  edit-lock.ts): a placeholder too, never a leaving time. */
const endTimeKnown = ({ start, end }: PairedDuty) =>
  !!end && timeKnown(end) && !(start && !timeKnown(start) && isStaff(end) && msOf(end) - msOf(start) <= MINUTE)

function leftOf(duty: PairedDuty, window: Window | null): { left: Left; filedLate: boolean } {
  const end = duty.end!
  if (!endTimeKnown(duty)) return { left: null, filedLate: false }
  const at = msOf(end)
  if (window && !isStaff(end) && at > window.e + LATE_END_MS) {
    const hours = end.hoursRendered
    const claimedEnd = duty.start && timeKnown(duty.start) && hours !== null ? msOf(duty.start) + hours * HOUR : null
    // A long duty (a true 24 hours) ends well after its shift: filed close to the claimed end, the End is on time.
    if (claimedEnd !== null && at <= claimedEnd + LATE_END_MS) return { left: { at, about: false }, filedLate: false }
    return { left: claimedEnd === null ? null : { at: claimedEnd, about: true }, filedLate: true }
  }
  return { left: { at, about: isStaff(end) }, filedLate: false }
}

function filingOf(row: BoardRow | null, known: boolean, filedLate = false): Filing | null {
  if (!row) return null
  const byStaff = isStaff(row)
  return {
    at: known ? row.submittedAt : null,
    about: byStaff && known,
    byStaff,
    filedLate,
    claimedHours: row.type === 'end' ? row.hoursRendered : null,
  }
}

/** A day guard's leaving time when no day hours are saved. With no shift end to judge a late filing against, the filing time alone
 *  says nothing: the earlier of it and Start + claimed hours; null when either is missing. */
function leftByClaim({ start, end }: PairedDuty): number | null {
  if (!start || !end || !timeKnown(start) || !timeKnown(end) || end.hoursRendered === null) return null
  return Math.min(msOf(end), msOf(start) + end.hoursRendered * HOUR)
}

type ShiftArgs = {
  date: string
  shift: ShiftCode
  required: number
  served: boolean
  hours: ShiftHours | null
  duties: PairedDuty[]
  /** The same date's day duties, for a night shift: a guard who stayed fills an empty post. */
  dayDuties: PairedDuty[]
  dayHours: ShiftHours | null
  dayOffNames: string[]
  dayOffIds: string[]
  /** Guards whose End here closes a Start outside the list. */
  closesElsewhere: string[]
  today: string
  nowMs: number
  unchecked: Unchecked
}

function shiftView(a: ShiftArgs): ShiftView {
  const { required, nowMs } = a
  // The store's current hours say nothing about a date older than yesterday.
  const recent = a.date >= addDaysPHT(a.today, -1)
  const window = windowOf(a.date, a.hours)
  const claims = recent ? window : null

  const uncheckedEnd = (d: PairedDuty) => !d.startId && a.unchecked.ends.has(d.guardId)
  const stillOpen = (d: PairedDuty) => !!d.start && !d.end && !d.endedElsewhere
  const uncheckedStart = (d: PairedDuty) => stillOpen(d) && a.unchecked.starts.has(d.guardId)
  const counted = a.duties.filter((d) => !uncheckedEnd(d))
  const open = counted.filter(stillOpen)
  const orphans = a.duties.filter((d) => !d.startId)
  const reportedGuards = new Set(counted.map((d) => d.guardId))
  const openGuards = new Set(open.map((d) => d.guardId))
  const reported = reportedGuards.size
  const have = openGuards.size

  const judged = counted.map((duty) => ({ duty, ...(duty.end ? leftOf(duty, claims) : { left: null, filedLate: false }) }))
  const there = (j: (typeof judged)[number]) => !j.duty.end || !j.left || !claims || j.left.at >= claims.e - NEAR_END_MS
  const atEnd = new Set(judged.filter(there).map((j) => j.duty.guardId)).size

  const duties: Duty[] = a.duties.map((d) => ({
    guardId: d.guardId,
    guardName: d.guardName,
    workDate: d.workDate,
    startId: d.startId,
    endId: d.end?.id ?? null,
    unmatchedStaffEndId: d.staffEnd?.id ?? null,
    start: filingOf(d.start, !!d.start && timeKnown(d.start)),
    end: filingOf(d.end, endTimeKnown(d), judged.find((j) => j.duty === d)?.filedLate),
    endedElsewhere: d.endedElsewhere,
  }))

  // Outside filings are said first, so they show under every status ("—" and "Closed" included).
  const findings: Finding[] = [
    ...[...new Set(a.closesElsewhere)].map((guard): Finding => ({ kind: 'closes_other_store', guard })),
    ...[...new Set(a.duties.filter((d) => d.endedElsewhere).map((d) => d.guardName))].map((guard): Finding => ({ kind: 'ended_other_store', guard })),
  ]
  const base = {
    required, have, reported, atEnd, coveredByDay: 0, duties, dayOffNames: a.dayOffNames, dayOffIds: a.dayOffIds,
    over: window ? nowMs >= window.e : a.date < a.today,
  }
  const view = (status: ShiftStatus, extra: Partial<ShiftView> = {}): ShiftView => ({
    ...base,
    status,
    at: null,
    running: a.served && required > 0
      && (window ? nowMs >= window.s && nowMs < window.e : status === 'on_duty' || status === 'partial_on_duty'),
    needsAction: NEEDS_ACTION.has(status),
    findings,
    ...extra,
  })

  if (!a.served) return view('closed')
  if (required === 0 && a.duties.length === 0) return view('na')

  // Each guard's own marks.
  for (const { duty, left, filedLate } of judged) {
    const guard = duty.guardName
    const { start, end } = duty
    const startsAt = start && timeKnown(start) ? msOf(start) : null
    // Whole minutes, as the DMC judges late (lib/dmc/cell-compliance.ts): seconds are dropped before the grace is compared.
    const lateBy = claims && startsAt !== null ? Math.floor((startsAt - claims.s) / MINUTE) : 0
    if (lateBy > LATE_GRACE_MINUTES) findings.push({ kind: 'started_late', guard, minutes: lateBy })
    if ((start && !timeKnown(start)) || (end && !endTimeKnown(duty))) {
      findings.push({ kind: 'time_unknown', guard, hours: end?.hoursRendered ?? null })
    } else if (end) {
      const hours = end.hoursRendered
      if (claims) {
        if (filedLate) findings.push({ kind: 'end_filed_late', guard, at: end.submittedAt, hours })
        else if (left && left.at < claims.e - GRACE_MS) {
          findings.push({ kind: 'left_early', guard, minutes: Math.floor((claims.e - left.at) / MINUTE), about: left.about })
        }
        if (!filedLate && hours !== null && hours * HOUR < claims.e - claims.s) findings.push({ kind: 'claims', guard, hours })
      } else {
        // No window to judge against: the End as filed. A night End normally falls on the next day.
        const lastUsualDay = duty.shift === 'NS' ? addDaysPHT(duty.workDate, 1) : duty.workDate
        if (!isStaff(end) && phtDateOf(end.submittedAt) > lastUsualDay) findings.push({ kind: 'end_as_filed', guard, at: end.submittedAt, hours })
        else if (hours !== null) findings.push({ kind: 'claims', guard, hours })
      }
    }
    if (stillOpen(duty) && isStaff(start!)) findings.push({ kind: 'staff_must_end', guard })
    if (duty.staffEnd && !end) findings.push({ kind: 'staff_end_unmatched', guard, hours: duty.staffEnd.hoursRendered })
  }

  /** What an open duty reads once its shift is over (or, with no hours saved, on a day it cannot be called running). */
  const openStatus = (): ShiftStatus => {
    if (open.some(uncheckedStart)) return 'end_unchecked'
    const pending = claims
      ? nowMs < claims.e + LATE_END_MS
      : recent && !window && open.some((d) => nowMs < msOf(d.start!) + NO_HOURS_OPEN_MS)
    return pending ? 'end_pending' : 'no_end'
  }
  const flagOpen = (status: ShiftStatus) => {
    if (status === 'no_end') findings.push({ kind: 'no_end_here' })
  }

  if (required === 0) {
    if (open.length > 0 && base.over) {
      const status = openStatus()
      if (status !== 'end_pending') { findings.push({ kind: 'also', status }); flagOpen(status) }
    }
    return view('reported_no_post')
  }
  if (!window && a.date >= a.today && a.duties.length === 0) return view('hours_not_set')

  const dayOff = a.dayOffNames.length > 0
  const nightNobody = a.shift === 'NS' && reported === 0
  const dayWindow = recent ? windowOf(a.date, a.dayHours) : null
  const dayLeft = a.dayDuties.filter((d) => d.end).map((d) => ({
    guardId: d.guardId, at: (dayWindow ? leftOf(d, dayWindow).left?.at : leftByClaim(d)) ?? null,
  }))
  // Each day guard who stayed the night fills one post still empty at its end; a guard who reported for the night is not counted again.
  const stayed = a.shift !== 'NS' ? [] : (claims
    ? dayLeft.filter((d) => d.at !== null && d.at >= claims.e - NEAR_END_MS)
    : a.dayDuties.filter((d) => (d.end?.hoursRendered ?? 0) >= COVER_CLAIM_HOURS)).map((d) => d.guardId)
  const coveredByDay = Math.min(new Set(stayed.filter((id) => !reportedGuards.has(id))).size, Math.max(0, required - atEnd))

  // The lines that explain a shift with guards missing.
  const explain = (status: ShiftStatus, filled = reported) => {
    if (nightNobody && claims && nowMs >= claims.s && status !== 'covered_by_day') {
      const stayed = dayLeft.flatMap((d) => (d.at !== null && d.at > claims.s ? [d.at] : []))
      if (stayed.length > 0) findings.push({ kind: 'day_guard_until', at: isoOf(Math.max(...stayed)) })
      else if (nowMs < claims.e && a.dayDuties.some(stillOpen)) findings.push({ kind: 'day_guard_on' })
    }
    if (dayOff && filled < required) findings.push({ kind: 'day_off', names: a.dayOffNames })
  }

  if (claims && nowMs < claims.s) {
    return have >= required ? view('on_duty') : view('due', { at: isoOf(claims.s) })
  }

  if (claims && nowMs < claims.e) {
    if (have >= required) return view('on_duty')
    const gone = new Map<string, number | null>()
    for (const { duty, left } of judged) {
      if (openGuards.has(duty.guardId)) continue
      const last = gone.get(duty.guardId)
      const at = left?.at ?? null
      gone.set(duty.guardId, at === null || last === null ? null : Math.max(at, last ?? at))
    }
    const nearEnd = [...gone.values()].filter((at): at is number => at !== null && at >= claims.e - NEAR_END_MS)
    if (gone.size > 0 && nearEnd.length >= required - have) return view('ended_near', { at: isoOf(Math.max(...nearEnd)) })
    const inGrace = nowMs < claims.s + GRACE_MS
    const status: ShiftStatus = have > 0 ? 'partial_on_duty'
      : inGrace ? 'due'
      : dayOff && reported === 0 ? 'reliever_needed'
      : [...gone.values()].includes(null) ? 'ended_time_unknown'
      : reported > 0 ? 'ended_early'
      : 'no_start'
    if (orphans.some(uncheckedEnd)) findings.push({ kind: 'also', status: 'end_unchecked' })
    explain(status)
    return view(status, status === 'partial_on_duty' ? { needsAction: !inGrace } : {})
  }

  // No hours saved: a recent open duty is on duty until 24 hours after its Start.
  if (!window && recent && open.length > 0 && !open.some(uncheckedStart)
    && open.every((d) => nowMs < msOf(d.start!) + NO_HOURS_OPEN_MS)) {
    if (have >= required) return view('on_duty')
    explain('partial_on_duty')
    return view('partial_on_duty', { needsAction: true })
  }

  // The shift is over, or no time claim is made: the first match is the status, the others stay as lines under it.
  const short = reported > 0 && reported + coveredByDay < required
  const status: ShiftStatus = orphans.length > 0 ? (orphans.some(uncheckedEnd) ? 'end_unchecked' : 'start_missing')
    : reported === 0 ? (coveredByDay >= required ? 'covered_by_day' : coveredByDay > 0 ? 'short_reported' : dayOff ? 'no_reliever' : 'no_start')
    : short ? 'short_reported'
    : claims && atEnd + coveredByDay < required ? (required > 1 ? 'short_at_end' : 'ended_early')
    : open.length > 0 ? openStatus()
    : 'completed'

  if (short && status !== 'short_reported') findings.push({ kind: 'also', status: 'short_reported' })
  if (open.length > 0) {
    const state = openStatus()
    if (state !== status) findings.push({ kind: 'also', status: state })
    flagOpen(state)
  }
  if (reported > 0 && coveredByDay > 0) findings.push({ kind: 'day_guard_posts', posts: coveredByDay })
  if (status !== 'covered_by_day' && (reported + coveredByDay < required || NEEDS_ACTION.has(status))) explain(status, reported + coveredByDay)
  return view(status, { needsAction: NEEDS_ACTION.has(status) || short, coveredByDay })
}

/** Statuses that a still-open duty of the previous night explains. */
const MISSING_START = new Set<ShiftStatus>(['due', 'no_start', 'reliever_needed', 'no_reliever', 'partial_on_duty', 'short_reported'])

export function buildShiftBoard(input: ShiftBoardInput): ShiftBoard {
  const { date, nowMs } = input
  const unchecked = input.unchecked ?? { ends: new Set<string>(), starts: new Set<string>() }
  const today = phtDateOf(isoOf(nowMs))
  const prev = addDaysPHT(date, -1)
  const stores = new Map(input.stores.map((s) => [s.id, s]))

  const dutiesAt = new Map<string, PairedDuty[]>()
  const { duties: paired, closesElsewhere, worked } = pairDuties(input.rows, stores, input.elsewhere)
  for (const duty of paired) {
    const key = `${duty.storeId}|${duty.date}|${duty.shift}`
    const list = dutiesAt.get(key)
    if (list) list.push(duty)
    else dutiesAt.set(key, [duty])
  }

  const closesAt = new Map<string, string[]>()
  for (const c of closesElsewhere) {
    const key = `${c.storeId}|${c.date}|${c.shift}`
    closesAt.set(key, [...(closesAt.get(key) ?? []), c.guardName])
  }

  // A day-off counts only for a guard with no Start or End whose work date is that date: this morning's End of last night's
  // duty belongs to yesterday. A guard's latest day-off of the date says at which store.
  const dayOffAt = new Map<string, BoardRow[]>()
  for (const day of [date, prev]) {
    const latest = new Map<string, BoardRow>()
    for (const row of input.rows.filter((r) => r.type === 'day_off' && phtDateOf(r.submittedAt) === day).sort((a, b) => msOf(a) - msOf(b))) {
      latest.set(row.guardId, row)
    }
    for (const row of latest.values()) {
      if (worked.has(`${row.guardId}|${day}`)) continue
      const key = `${row.storeId}|${day}`
      dayOffAt.set(key, [...(dayOffAt.get(key) ?? []), row])
    }
  }

  const boundaries: number[] = []
  const out = new Map<string, StoreBoard>()
  for (const store of input.stores) {
    const build = (day: string, shift: ShiftCode, required: number, served: boolean): ShiftView => {
      const duties = dutiesAt.get(`${store.id}|${day}|${shift}`) ?? []
      const window = windowOf(day, store.hours[shift])
      const off = dayOffAt.get(`${store.id}|${day}`) ?? []
      if (served && required > 0 && day >= addDaysPHT(today, -1)) {
        if (window) boundaries.push(window.s, window.s + GRACE_MS, window.e, window.e + LATE_END_MS)
        else for (const d of duties) if (d.start && !d.end && !d.endedElsewhere) boundaries.push(msOf(d.start) + NO_HOURS_OPEN_MS)
      }
      return shiftView({
        date: day, shift, required, served, duties, today, nowMs, unchecked,
        hours: store.hours[shift],
        dayDuties: dutiesAt.get(`${store.id}|${day}|DS`) ?? [],
        dayHours: store.hours.DS,
        dayOffNames: off.map((r) => r.guardName),
        dayOffIds: off.map((r) => r.id),
        closesElsewhere: closesAt.get(`${store.id}|${day}|${shift}`) ?? [],
      })
    }

    const nightBefore = date === today && store.prevServed
      && (store.prevRequired.NS > 0 || dutiesAt.has(`${store.id}|${prev}|NS`) || closesAt.has(`${store.id}|${prev}|NS`))
    const lastNight = nightBefore ? build(prev, 'NS', store.prevRequired.NS, true) : null
    const day = build(date, 'DS', store.required.DS, store.served)
    const night = build(date, 'NS', store.required.NS, store.served)

    // An earlier duty that never ended explains a missing Start on the cells after it.
    const stuck = lastNight?.over
      ? lastNight.duties.filter((d) => d.startId && !d.endId && !d.endedElsewhere).map((d) => d.guardName)
      : []
    for (const [cell, shift] of [[day, 'DS'], [night, 'NS']] as const) {
      const window = windowOf(date, store.hours[shift])
      if (!window || nowMs < window.s || !MISSING_START.has(cell.status)) continue
      const here = new Set(cell.duties.map((d) => d.guardName))
      for (const guard of stuck) if (!here.has(guard)) cell.findings.push({ kind: 'earlier_open', guard })
    }
    out.set(store.id, { lastNight, day, night })
  }

  let nextChangeAt: number | null = null
  if (date >= addDaysPHT(today, -1)) {
    // Midnight always changes the board; it also keeps the wait under a day.
    nextChangeAt = Math.min(instant(addDaysPHT(today, 1), '00:00'), ...boundaries.filter((t) => t > nowMs))
  }
  return { stores: out, nextChangeAt }
}
