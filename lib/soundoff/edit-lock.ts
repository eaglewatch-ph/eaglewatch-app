// Period-lock helpers for editing / deleting a guard sound-off.
//
// The DTR cell a sound-off lands on is NOT the UTC date of submitted_at:
//   • a Start (or day_off) belongs to its own PHT date;
//   • an End belongs to the PHT date of the latest live Start STRICTLY before it
//     that no live End closes — an End strictly after that Start and strictly
//     before this one (SQL `soundoff_work_date`) — else its own PHT date (an
//     orphan End). "Strictly" matters: a Start and an End at the SAME instant (older
//     staff backfills stamped both at PHT noon) do not pair, so the Start stays open
//     for the guard's next End.
// A lock check keyed on `String(submitted_at).slice(0, 10)` therefore tests the
// wrong payroll period for 00:00–07:59 PHT sound-offs and for cross-midnight ends.
//
// A delete is wider than an edit: trigger `rederive_dtr_from_soundoff_change`
// re-derives the row's own anchored cell AND every anchored cell of the guard's
// start/end rows within ±2 days (evaluated after the delete), so a delete can
// rewrite neighbouring cells — every one of them must be open.
//
// Fail-closed by construction: an unparseable timestamp, a failed read or an
// empty cell list never reads as "open" (null / 'unknown' => the caller refuses
// a non-admin). The one deliberate "open" is no detachment anywhere in the
// operation (no payroll batch — owner decision), made explicit in
// `lockStateForOperation`.
//
// Ordering: anchors are decided by comparing timestamps at MICROSECOND precision
// (the database's), never by list position or ms-truncated values, so a tie
// resolves the way SQL resolves it whatever order the database returned the rows.
//
// Server-side only: pure parts are unit-tested, the loaders/lock take a client.

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { addDaysPHT, isNoonPhtAnchor, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { periodLockState, type PeriodLockState } from '@/lib/dtr-scope'

export type StartEndRow = {
  id: string
  type: string
  submitted_at: string
  detachment_id: string | null
}

export type LockCell = { detachmentId: string; workDate: string }

/** Where a sound-off lands: the DTR work date, and the detachment of the row that
 *  anchors it (the Start an End closes; the row itself otherwise). */
export type Anchor = { workDate: string; anchorDetachmentId: string | null }

const DAY_MS = 24 * 60 * 60 * 1000
const DAY_US = DAY_MS * 1000
// How far back a delete's neighbours look for the Start they close, and how far
// the neighbourhood reaches either side of the deleted row.
export const LOOKBACK_DAYS = 31
export const NEIGHBOURHOOD_DAYS = 2

const parseMs = (iso: string): number | null => {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : ms
}

// Microseconds since the epoch, keeping the sub-millisecond digits PostgREST returns
// ("…00:30:00.123456+00:00") that Date.parse drops. ~1.8e15 today: exact in a double.
export const parseMicros = (iso: string): number | null => {
  const frac = /\.(\d+)/.exec(iso)?.[1] ?? ''
  const ms = parseMs(iso.replace(/\.\d+/, ''))
  return ms === null ? null : ms * 1000 + Number(frac.slice(0, 6).padEnd(6, '0'))
}

/** The inverse of parseMicros: an ISO string with SIX fractional digits ("…00:30:00.123456Z"), so a bound sent to the database keeps the
 *  microsecond the trigger's `BETWEEN p_ref - 2 days AND p_ref + 2 days` compares at. */
export const isoFromMicros = (us: number): string => {
  const ms = Math.floor(us / 1000)
  const sub = String(us - ms * 1000).padStart(3, '0')
  return new Date(ms).toISOString().replace(/\.(\d{3})Z$/, `.$1${sub}Z`)
}

// Rows tie on submitted_at (older backfills stamped a Start and an End at the same noon): the id breaks the tie, in the loader AND in the
// SQL pin (guard_soundoff_pin_check), so the "latest row before the window" is the same row on both sides.
const byMicrosThenId = (a: StartEndRow, b: StartEndRow): number =>
  ((parseMicros(a.submitted_at) ?? 0) - (parseMicros(b.submitted_at) ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = { from: (table: string) => any }

/** The guard's non-deleted start/end rows from aroundIso−31d to aroundIso+2d (inclusive, at MICROSECOND precision: the window
 *  the DELETE trigger re-derives and the one the SQL pin recomputes from the target's stored submitted_at), ascending by
 *  (submitted_at, id), preceded by the latest Start AND the latest End BEFORE that window (SQL soundoff_work_date has no lower
 *  bound, so without them the first window rows would get a wrong anchor; one latest row of either type cannot tell a tied Start/End
 *  pair apart; "latest" = submitted_at DESC, id DESC). Returns null when a read fails or any timestamp is unparseable (caller
 *  treats that as "unknown"). */
export async function loadGuardStartEndRows(
  client: Client,
  guardId: string,
  aroundIso: string,
): Promise<StartEndRow[] | null> {
  try {
    const center = parseMicros(aroundIso)
    if (center === null) return null
    const fromIso = isoFromMicros(center - LOOKBACK_DAYS * DAY_US)
    const toIso = isoFromMicros(center + NEIGHBOURHOOD_DAYS * DAY_US)
    // Paged: PostgREST caps one response at max_rows (1000), and a window cut short would never match the SQL pin's full set (#2590).
    // (submitted_at, id) is already a total order, so no extra tiebreak is appended. A failed page throws => null below.
    const data = await fetchAllRows<StartEndRow>(
      () => client
        .from('guard_soundoffs')
        .select('id, type, submitted_at, detachment_id')
        .eq('guard_id', guardId)
        .in('type', ['start', 'end'])
        .is('deleted_at', null)
        .gte('submitted_at', fromIso)
        .lte('submitted_at', toIso)
        .order('submitted_at', { ascending: true })
        .order('id', { ascending: true }),
      1000,
      { tiebreak: null },
    )
    for (const r of data) if (parseMs(r.submitted_at) === null) return null
    const before: StartEndRow[] = []
    for (const type of ['start', 'end']) {
      const { data: prev, error: prevError } = await client
        .from('guard_soundoffs')
        .select('id, type, submitted_at, detachment_id')
        .eq('guard_id', guardId)
        .eq('type', type)
        .is('deleted_at', null)
        .lt('submitted_at', fromIso)
        .order('submitted_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
      if (prevError || !Array.isArray(prev)) return null
      for (const r of prev as StartEndRow[]) {
        if (parseMs(r.submitted_at) === null) return null
        before.push(r)
      }
    }
    before.sort(byMicrosThenId)
    return [...before, ...data]
  } catch {
    return null
  }
}

const SECOND_US = 1_000_000
const MINUTE_US = 60 * SECOND_US

/** A Start at the noon date stamp has no recorded time: its End takes the minimal minute. Otherwise the claimed hours, at least that. */
const claimedMicros = (startUs: number, hours: number): number =>
  isNoonPhtAnchor(isoFromMicros(startUs)) ? MINUTE_US : Math.max(Math.round(hours * 3600 * SECOND_US), MINUTE_US)

/** File End for ONE Start: the `submitted_at` of the staff End that closes exactly `start`: Start + hours, never later than `nowMs`.
 *  null = no safe time: the Start is not in the past, or another Start or End of the guard is at or after it (it is closed, or this End
 *  would not be its own; a tie at one instant counts), or the read no longer holds it. `sinceStart`: the guard's live start / end rows from the Start's instant on. */
export function endStampForStart(start: StartEndRow, sinceStart: StartEndRow[], hours: number, nowMs: number): string | null {
  const startUs = parseMicros(start.submitted_at)
  if (startUs === null || sinceStart.length === 0 || sinceStart.some((r) => r.id !== start.id)) return null
  const stampUs = Math.min(startUs + claimedMicros(startUs, hours), nowMs * 1000)
  return stampUs > startUs ? isoFromMicros(stampUs) : null
}

/** The `submitted_at` of an End that staff file after the fact for `workDate`: PHT noon, unless the guard's latest Start of that date is at
 *  or after noon and still open. Noon is BEFORE a night Start, so an End there would not close it and the duty would stay open. It then
 *  lands at Start + hours (the DTR's time_out / hours_worked stay true), at least a minute after the Start (hours may be 0) and before the
 *  guard's next Start. A Start that is itself the noon anchor has no recorded time, so hours are not added to it (the result would read as a
 *  real clock time and could flag an extension): the End lands that minimal minute after it. `rows`: loadGuardStartEndRows centred on the
 *  NEXT day, so the window covers a 48-hour End, plus the guard's first rows after that window, so a later closing End is seen. */
export function backfillEndStamp(rows: StartEndRow[], workDate: string, hours: number): string {
  const noon = `${workDate}T12:00:00+08:00`
  const noonUs = parseMicros(noon)
  if (noonUs === null) return noon
  let startUs: number | null = null
  for (const r of rows) {
    const us = r.type === 'start' ? parseMicros(r.submitted_at) : null
    if (us !== null && us >= noonUs && phtDateOf(r.submitted_at) === workDate && (startUs === null || us > startUs)) startUs = us
  }
  if (startUs === null) return noon
  let nextStartUs = Infinity
  for (const r of rows) {
    const us = r.type === 'start' ? parseMicros(r.submitted_at) : null
    if (us !== null && us > startUs && us < nextStartUs) nextStartUs = us
  }
  const closed = rows.some((r) => {
    const us = r.type === 'end' ? parseMicros(r.submitted_at) : null
    return us !== null && us > startUs && us <= nextStartUs
  })
  if (closed) return noon
  const stampUs = Math.min(startUs + claimedMicros(startUs, hours), nextStartUs - SECOND_US)
  return stampUs > startUs ? isoFromMicros(stampUs) : noon
}

/** The target's anchor, exactly as SQL soundoff_work_date: for an End, the latest
 *  live Start STRICTLY before it (no lower bound), unless a live End lies strictly
 *  after that Start and strictly before the target — then the End is an orphan on
 *  its own date. (Taking the latest Start first is equivalent to SQL's "latest
 *  Start with no closing End": an End that closes it closes every earlier Start
 *  too.) A Start / day_off anchors to itself. null on a read error or bad timestamp. */
export async function resolveAnchor(
  client: Client,
  target: { guard_id: string; type: string; submitted_at: string; detachment_id: string | null },
): Promise<Anchor | null> {
  try {
    if (parseMs(target.submitted_at) === null) return null
    const own: Anchor = { workDate: phtDateOf(target.submitted_at), anchorDetachmentId: target.detachment_id }
    if (target.type !== 'end') return own
    const { data, error } = await client
      .from('guard_soundoffs')
      .select('id, type, submitted_at, detachment_id')
      .eq('guard_id', target.guard_id)
      .eq('type', 'start')
      .is('deleted_at', null)
      .lt('submitted_at', target.submitted_at)
      .order('submitted_at', { ascending: false })
      .limit(1)
    if (error || !Array.isArray(data)) return null
    const start = (data as StartEndRow[])[0]
    if (!start || start.type !== 'start') return own
    if (parseMs(start.submitted_at) === null) return null
    // Both bounds are the database's own timestamp text, so the comparison keeps
    // microseconds and a tied End (same instant as the Start) does not count.
    const { data: closing, error: closingError } = await client
      .from('guard_soundoffs')
      .select('id')
      .eq('guard_id', target.guard_id)
      .eq('type', 'end')
      .is('deleted_at', null)
      .gt('submitted_at', start.submitted_at)
      .lt('submitted_at', target.submitted_at)
      .limit(1)
    if (closingError || !Array.isArray(closing)) return null
    if (closing.length > 0) return own
    return { workDate: phtDateOf(start.submitted_at), anchorDetachmentId: start.detachment_id }
  } catch {
    return null
  }
}

/** The Start row that the End rows[i] closes, by SQL soundoff_work_date's rule: the latest Start strictly before it, unless an End
 *  lies strictly between the two. Decided by microsecond timestamps, never by position, so the order of tied rows does not matter.
 *  null = an orphan End, or rows[i] is not an End. Rows must have parseable timestamps (the loader guarantees it). */
export function closedStartAt(rows: StartEndRow[], i: number): StartEndRow | null {
  const row = rows[i]
  const t = parseMicros(row.submitted_at)
  if (row.type !== 'end' || t === null) return null
  let start: StartEndRow | null = null
  let startUs = -Infinity
  for (const r of rows) {
    const us = r.type === 'start' ? parseMicros(r.submitted_at) : null
    if (us !== null && us < t && us > startUs) { start = r; startUs = us }
  }
  if (!start) return null
  const closed = rows.some((r) => {
    const us = r.type === 'end' ? parseMicros(r.submitted_at) : null
    return us !== null && us > startUs && us < t
  })
  return closed ? null : start
}

/** Anchor of rows[i] within the loaded list, by the same rule as resolveAnchor: an End anchors to the Start it closes
 *  (closedStartAt), anything else to itself. */
export function anchorAt(rows: StartEndRow[], i: number): Anchor {
  const row = closedStartAt(rows, i) ?? rows[i]
  return { workDate: phtDateOf(row.submitted_at), anchorDetachmentId: row.detachment_id }
}

/** The target's anchor read from a JUDGED snapshot (the loader's rows) instead of a fresh resolveAnchor read: a judgment and the
 *  pin the RPC checks must see the same rows. A Start / day-off anchors to itself; an End must be one of the rows (a window that
 *  does not hold it cannot be judged: null). */
export function anchorFromSnapshot(
  rows: StartEndRow[] | null,
  target: { id?: string; type: string; submitted_at: string; detachment_id: string | null },
): Anchor | null {
  if (!rows || parseMs(target.submitted_at) === null) return null
  if (target.type !== 'end') return { workDate: phtDateOf(target.submitted_at), anchorDetachmentId: target.detachment_id }
  const i = rows.findIndex((r) => r.id === target.id)
  return i < 0 ? null : anchorAt(rows, i)
}

/** The snapshot as it would read after `target` becomes `next` (type / store changed): the row stays in the list when its new
 *  type is start / end, leaves it for a day-off. Ascending by (submitted_at, id), like the loader. */
export function simulateRows(rows: StartEndRow[], target: { id: string }, next: StartEndRow): StartEndRow[] {
  const rest = rows.filter((r) => r.id !== target.id)
  return (next.type === 'start' || next.type === 'end' ? [...rest, next] : rest).sort(byMicrosThenId)
}

type AnchorTarget = { guard_id: string; type: string; submitted_at: string; detachment_id: string | null }

/**
 * The anchors of many legs (the Sound-off History page) with ONE loadGuardStartEndRows per guard window instead of resolveAnchor's
 * two queries per End (#2225). Returns `(leg) => Anchor | null`, answering exactly what resolveAnchor answers for that leg.
 *
 * A loaded window anchors every target inside it (loadGuardStartEndRows prepends the latest Start and End BEFORE the window, so a
 * target at its start still sees the Start it closes). Each guard's End legs are therefore covered greedily: a window centred
 * LOOKBACK_DAYS after the earliest uncovered End spans that End through LOOKBACK_DAYS + NEIGHBOURHOOD_DAYS later; a page whose Ends
 * span a longer range gets one more window per stretch. Windows load lazily, at the first leg that needs them, so a guard nobody asks
 * about costs nothing. A Start / day_off anchors to itself with no read; a leg the batch was not built from falls back to resolveAnchor.
 * null (never throws) on an unparseable timestamp or a failed read, like resolveAnchor.
 */
export function batchedAnchorResolver(
  client: Client,
  legs: readonly AnchorTarget[],
): (leg: AnchorTarget) => Promise<Anchor | null> {
  const SPAN_MS = (LOOKBACK_DAYS + NEIGHBOURHOOD_DAYS) * DAY_MS
  type Win = { fromMs: number; toMs: number; centerIso: string; rows?: Promise<StartEndRow[] | null> }
  const endTimes = new Map<string, number[]>()
  for (const l of legs) {
    const ms = l.type === 'end' ? parseMs(l.submitted_at) : null
    if (ms === null) continue
    const list = endTimes.get(l.guard_id) ?? []
    list.push(ms)
    endTimes.set(l.guard_id, list)
  }
  const windows = new Map<string, Win[]>()
  for (const [guard, times] of endTimes) {
    const wins: Win[] = []
    for (const t of [...times].sort((a, b) => a - b)) {
      const last = wins[wins.length - 1]
      if (last && t <= last.toMs) continue
      wins.push({ fromMs: t, toMs: t + SPAN_MS, centerIso: new Date(t + LOOKBACK_DAYS * DAY_MS).toISOString() })
    }
    windows.set(guard, wins)
  }
  const load = (guardId: string, w: Win): Promise<StartEndRow[] | null> => {
    if (!w.rows) w.rows = loadGuardStartEndRows(client, guardId, w.centerIso)
    return w.rows
  }
  return async (leg) => {
    try {
      const ms = parseMs(leg.submitted_at)
      if (ms === null) return null
      if (leg.type !== 'end') return { workDate: phtDateOf(leg.submitted_at), anchorDetachmentId: leg.detachment_id }
      const win = windows.get(leg.guard_id)?.find((w) => ms >= w.fromMs && ms <= w.toMs)
      if (!win) return await resolveAnchor(client, leg)
      const rows = await load(leg.guard_id, win)
      if (!rows) return null
      // The target itself, appended: anchorAt only looks at Starts strictly before it and Ends strictly between, so a copy of the
      // real row already in the list (same instant) never closes its own Start.
      const withTarget: StartEndRow[] = [...rows, { id: '', type: 'end', submitted_at: leg.submitted_at, detachment_id: leg.detachment_id }]
      return anchorAt(withTarget, withTarget.length - 1)
    } catch {
      return null
    }
  }
}

/** Whether any worked (start / end) sound-off of the list anchors to `workDate`, by the SQL rule of anchorAt (a closing End must be strictly
 *  later than its Start). The Day-Off submit guard's question; rows need only a type and a timestamp. */
export function anyAnchoredOn(rows: { type: string; submitted_at: string }[], workDate: string): boolean {
  const list: StartEndRow[] = rows.map((r, i) => ({ id: String(i), type: r.type, submitted_at: r.submitted_at, detachment_id: null }))
  return list.some((r, i) => (r.type === 'start' || r.type === 'end') && anchorAt(list, i).workDate === workDate)
}

/** The cells an EDIT of one row touches: its anchored date under the edited
 *  row's detachment AND the anchoring row's detachment (non-null, deduped). An
 *  empty list means no detachment is involved at all (no batch => open). */
export function editLockCells(
  target: { detachment_id: string | null },
  anchor: Anchor,
): LockCell[] {
  const dets = new Set<string>()
  if (target.detachment_id) dets.add(target.detachment_id)
  if (anchor.anchorDetachmentId) dets.add(anchor.anchorDetachmentId)
  return [...dets].map((detachmentId) => ({ detachmentId, workDate: anchor.workDate }))
}

/** An End's OWN PHT date under the End's own detachment. The anchored cell is the one
 *  a write rewrites, but #1396 also refused an End whose own date was closed; keeping
 *  that makes this model a fail-closed superset of it. Empty for anything but an End
 *  with a detachment (a Start's anchored date already IS its own date). */
function ownDateCells(target: { type: string; detachment_id: string | null; submitted_at: string }): LockCell[] {
  if (target.type !== 'end' || !target.detachment_id) return []
  return [{ detachmentId: target.detachment_id, workDate: phtDateOf(target.submitted_at) }]
}

/** The detachments of the EXISTING dtr_entries cell(s) of this guard on the given
 *  work dates. One cell exists per (guard, work_date) and its detachment is whatever
 *  the last derive wrote (an End's detachment wins over its Start's), so a re-derive
 *  rewrites the cell under THAT detachment's payroll period. null on a read error. */
export async function loadDtrCellCells(
  client: Client,
  guardId: string,
  workDates: string[],
): Promise<LockCell[] | null> {
  if (workDates.length === 0) return []
  try {
    const { data, error } = await client
      .from('dtr_entries')
      .select('detachment_id, work_date')
      .eq('guard_id', guardId)
      .in('work_date', workDates)
    if (error || !Array.isArray(data)) return null
    const cells: LockCell[] = []
    for (const r of data as { detachment_id: string | null; work_date: string }[]) {
      if (r.detachment_id) cells.push({ detachmentId: r.detachment_id, workDate: r.work_date })
    }
    return cells
  } catch {
    return null
  }
}

/** The stores of the guard's LIVE day-offs on `workDates` (PHT). rederive_dtr_cell replays every live row anchored to a rebuilt date, day-offs
 *  included, so a delete rewrites (or creates) the cell of a day-off's store too: it must be judged and pinned like the other cells.
 *  null = the read failed. */
export async function loadDayOffCells(
  client: Client,
  guardId: string,
  workDates: string[],
): Promise<LockCell[] | null> {
  if (workDates.length === 0) return []
  try {
    const sorted = [...workDates].sort()
    const { data, error } = await client
      .from('guard_soundoffs')
      .select('type, detachment_id, submitted_at')
      .eq('guard_id', guardId)
      .eq('type', 'day_off')
      .is('deleted_at', null)
      .gte('submitted_at', phtDayBoundsUtc(sorted[0]).gteUtc)
      // R2-B6: EXCLUSIVE bound at the next PHT day's start: phtDayBoundsUtc's lteUtc is 23:59:59.999, which would drop a day-off in the last
      // 999 microseconds that the SQL (full-microsecond Manila date) still sees, so every retry would answer conflict
      .lt('submitted_at', phtDayBoundsUtc(addDaysPHT(sorted[sorted.length - 1], 1)).gteUtc)
    if (error || !Array.isArray(data)) return null
    const want = new Set(workDates)
    const cells: LockCell[] = []
    for (const r of data as { type: string; detachment_id: string | null; submitted_at: string }[]) {
      if (r.type === 'day_off' && r.detachment_id && want.has(phtDateOf(r.submitted_at))) {
        cells.push({ detachmentId: r.detachment_id, workDate: phtDateOf(r.submitted_at) })
      }
    }
    return cells
  } catch {
    return null
  }
}

export const dedupeCells = (cells: LockCell[]): LockCell[] => {
  const seen = new Set<string>()
  return cells.filter((c) => {
    const k = `${c.detachmentId}|${c.workDate}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/** The cells of an EDIT of `target` computed from `rows` alone (editCellsToLock without its DTR-cell read): the edited row's and its
 *  anchor's detachment (editLockCells), an End's own date, and the detachment of every row anchored to the date and of its anchor. */
export function editCellsFromRows(
  target: { guard_id: string; type: string; detachment_id: string | null; submitted_at: string },
  anchor: Anchor,
  rows: StartEndRow[],
): LockCell[] {
  const cells = [...editLockCells(target, anchor), ...ownDateCells(target)]
  rows.forEach((row, i) => {
    const a = anchorAt(rows, i)
    if (a.workDate !== anchor.workDate) return
    for (const det of [row.detachment_id, a.anchorDetachmentId]) {
      if (det) cells.push({ detachmentId: det, workDate: anchor.workDate })
    }
  })
  return dedupeCells(cells)
}

/** Every cell an EDIT of `target` can rewrite (plus an End's own date, ownDateCells). Editing re-derives the target's
 *  anchored cell, and that cell is ONE per (guard, work date): it is rebuilt from
 *  every start/end row anchored to that date and attributed to the detachment of
 *  the last of them (an End's wins), so the lock covers the edited row's and its
 *  anchor's detachment (editLockCells) PLUS the detachment of every loaded row
 *  anchored to the date, its anchoring Start's, and the existing dtr_entries cell's.
 *  `client` must see every row (service role). `preloaded` = the judged snapshot (null = that read failed; omitted = load here).
 *  null when any read fails. */
export async function editCellsToLock(
  client: Client,
  target: { guard_id: string; type: string; detachment_id: string | null; submitted_at: string },
  anchor: Anchor,
  preloaded?: StartEndRow[] | null,
): Promise<LockCell[] | null> {
  const rows = preloaded === undefined ? await loadGuardStartEndRows(client, target.guard_id, target.submitted_at) : preloaded
  if (!rows) return null
  const cells = editCellsFromRows(target, anchor, rows)
  const dtr = await loadDtrCellCells(client, target.guard_id, [anchor.workDate])
  if (!dtr) return null
  return dedupeCells([...cells, ...dtr])
}

/** Every cell a soft-delete of `target` can rewrite: cellsTouchedByDelete's, an End's own
 *  date (ownDateCells), PLUS the detachment of the existing dtr_entries cell on every touched date. null when
 *  the neighbourhood cannot be judged or a read fails. */
export async function deleteCellsToLock(
  client: Client,
  target: StartEndRow & { guard_id: string },
  anchor: Anchor,
  /** The guard's start/end rows when the caller already loaded them (null = that read failed); omitted = load here. */
  preloaded?: StartEndRow[] | null,
): Promise<LockCell[] | null> {
  return (await deleteCellsAndDates(client, target, anchor, preloaded))?.cells ?? null
}

/** deleteCellsToLock plus every touched work DATE (also those where no loaded row carries a detachment): the RPC's DTR pin asks
 *  for every existing dtr_entries cell of the guard on these dates to be among the judged cells. */
export async function deleteCellsAndDates(
  client: Client,
  target: StartEndRow & { guard_id: string },
  anchor: Anchor,
  preloaded?: StartEndRow[] | null,
): Promise<{ cells: LockCell[]; dates: string[] } | null> {
  const rows = preloaded === undefined ? await loadGuardStartEndRows(client, target.guard_id, target.submitted_at) : preloaded
  if (!rows) return null
  const touched = analyseDelete(
    { id: target.id, type: target.type, submitted_at: target.submitted_at, detachment_id: target.detachment_id },
    anchor,
    rows,
  )
  if (!touched) return null
  const dtr = await loadDtrCellCells(client, target.guard_id, touched.dates)
  if (!dtr) return null
  const dayOffs = await loadDayOffCells(client, target.guard_id, touched.dates)
  if (!dayOffs) return null
  return { cells: dedupeCells([...touched.cells, ...dtr, ...dayOffs, ...ownDateCells(target)]), dates: touched.dates }
}

/** Every (detachment, work date) cell a soft-delete of `target` can touch.
 *  Dates: the target's own anchored date plus the anchored date of every start/end
 *  row within ±2 days of it, computed both WITH and WITHOUT the target (the
 *  trigger re-derives after the delete). Detachments for each such date: the
 *  target's, the target anchor's, and — for every loaded row anchored to that date
 *  under either list — the row's own AND its anchoring row's detachment.
 *  `rowsAsc` is the DB-ordered window from loadGuardStartEndRows. Returns null
 *  when the neighbourhood cannot be judged (target start/end missing from the
 *  loaded rows, unparseable timestamp). An empty list means no detachment is
 *  involved at all. */
export function cellsTouchedByDelete(
  target: StartEndRow,
  targetAnchor: Anchor,
  rowsAsc: StartEndRow[],
): LockCell[] | null {
  return analyseDelete(target, targetAnchor, rowsAsc)?.cells ?? null
}

/** cellsTouchedByDelete plus every touched DATE, including dates on which no loaded
 *  row carries a detachment (the existing dtr_entries cell there still may). */
function analyseDelete(
  target: StartEndRow,
  targetAnchor: Anchor,
  rowsAsc: StartEndRow[],
): { cells: LockCell[]; dates: string[] } | null {
  // Microseconds: the trigger's "within 2 days" (BETWEEN p_ref - 2 days AND p_ref + 2 days) is at full precision, so a neighbour
  // exactly 2 days + 1 µs away is NOT touched and one exactly 2 days away IS.
  const t = parseMicros(target.submitted_at)
  if (t === null) return null
  const isWorked = target.type === 'start' || target.type === 'end'
  if (isWorked && !rowsAsc.some((r) => r.id === target.id)) return null
  const withoutTarget = rowsAsc.filter((r) => r.id !== target.id)

  // date -> detachments
  const byDate = new Map<string, Set<string>>()
  const add = (date: string, det: string | null) => {
    const set = byDate.get(date) ?? new Set<string>()
    if (det) set.add(det)
    byDate.set(date, set)
  }

  const touchedDates = new Set<string>([targetAnchor.workDate])
  const anchored: { date: string; row: StartEndRow; anchorDet: string | null }[] = []
  for (const list of [rowsAsc, withoutTarget]) {
    list.forEach((row, i) => {
      const a = anchorAt(list, i)
      anchored.push({ date: a.workDate, row, anchorDet: a.anchorDetachmentId })
      const us = parseMicros(row.submitted_at)
      if (row.id !== target.id && us !== null && Math.abs(us - t) <= NEIGHBOURHOOD_DAYS * DAY_US) {
        touchedDates.add(a.workDate)
      }
    })
  }

  for (const date of touchedDates) {
    add(date, target.detachment_id)
    if (date === targetAnchor.workDate) add(date, targetAnchor.anchorDetachmentId)
  }
  for (const { date, row, anchorDet } of anchored) {
    if (!touchedDates.has(date)) continue
    add(date, row.detachment_id)
    add(date, anchorDet)
  }

  const cells: LockCell[] = []
  for (const [workDate, dets] of byDate) {
    for (const detachmentId of dets) cells.push({ detachmentId, workDate })
  }
  return { cells, dates: [...touchedDates] }
}

/** 'closed' if ANY cell's payroll period is closed, else 'unknown' if any lock
 *  read failed (fail-closed), else 'open'. A missing batch / period stays 'open'
 *  (owner decision, see periodLockState). An EMPTY list is 'unknown', never
 *  'open': nothing was checked. */
export async function lockStateForCells(
  client: Client,
  cells: LockCell[],
): Promise<PeriodLockState> {
  if (cells.length === 0) return 'unknown'
  // Every cell is asked (no short-circuit on the first 'closed'): same verdict, and
  // each cell's period is read the way #1396's lock read all its dates.
  const states = await Promise.all(cells.map((c) => periodLockState(client, c.detachmentId, c.workDate)))
  return states.includes('closed') ? 'closed' : states.includes('unknown') ? 'unknown' : 'open'
}

/** The caller-facing lock verdict. `cells === null` (could not place the
 *  operation) => 'unknown'. An empty list => 'open' — and ONLY here: the builders
 *  above emit no cell only when no row involved has a detachment, i.e. no payroll
 *  batch to be closed (owner rule). */
export async function lockStateForOperation(
  client: Client,
  cells: LockCell[] | null,
): Promise<PeriodLockState> {
  if (cells === null) return 'unknown'
  if (cells.length === 0) return 'open'
  return lockStateForCells(client, cells)
}

/**
 * T-1951: the cells whose anchored WORK DATE moves (and the date an End anchored to before) because `target` is deleted or changes type. An End anchors to the latest Start it
 * closes, so deleting a Start or turning it into an End/day-off re-anchors the Ends after it (and a Start created from a day-off can
 * capture later Ends). Only rows OTHER than the target are returned (the target's own date is judged by the caller). Pure: `rows` are the
 * guard's start/end rows ascending (loadGuardStartEndRows); a target missing from them (a day-off turning into a Start/End) is inserted by
 * time first. `change.detachmentId` is the store the same save writes (a type + store change in one save): the changed row is simulated
 * with it, so the Ends it now anchors to are judged at the NEW store, not the one it is leaving. Omitted = the row keeps its stored store.
 */
export function reanchoredCells(
  rows: StartEndRow[],
  target: StartEndRow,
  change: { type: string; detachmentId?: string | null } | 'delete',
): LockCell[] {
  const sort = (list: StartEndRow[]) => [...list].sort(byMicrosThenId)
  const known = rows.some((r) => r.id === target.id)
  const before = known ? rows : rows.filter((r) => r.id !== target.id)
  const after = change === 'delete'
    ? rows.filter((r) => r.id !== target.id)
    : sort([
      ...rows.filter((r) => r.id !== target.id),
      { ...target, type: change.type, ...(change.detachmentId !== undefined ? { detachment_id: change.detachmentId } : {}) },
    ])
  const cells: LockCell[] = []
  after.forEach((row, i) => {
    if (row.id === target.id || row.type !== 'end') return
    const was = before.findIndex((r) => r.id === row.id)
    const prev = was >= 0 ? anchorAt(before, was) : null
    const now = anchorAt(after, i)
    if (prev && prev.workDate === now.workDate) return
    for (const det of [row.detachment_id, now.anchorDetachmentId]) {
      if (det) cells.push({ detachmentId: det, workDate: now.workDate })
    }
    // #2355 R4-F1: rederive_dtr_neighborhood also rebuilds the date this End anchored to BEFORE the change (e.g. its own date, when a type
    // change makes it stop being an orphan): that date is judged too, so a closed period refuses and the edit's un-confirm covers it.
    // An End that anchored to the target Start itself is not new: the target's own date is judged by the caller.
    if (prev && !(known && target.type === 'start' && prev.workDate === phtDateOf(target.submitted_at))) {
      for (const det of [row.detachment_id, prev.anchorDetachmentId]) {
        if (det) cells.push({ detachmentId: det, workDate: prev.workDate })
      }
    }
  })
  return dedupeCells(cells)
}
