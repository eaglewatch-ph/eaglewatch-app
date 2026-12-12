// lib/soundoff/divergence-load.ts
//
// Server loader: scans a trailing window of `dtr_entries` + `guard_soundoffs`
// for cells whose status disagrees with the guard's underlying sound-off
// history (see lib/soundoff/divergence.ts for the pure comparison + the
// precedence sources it must stay in sync with). Used by the admin drill
// page and the weekly sweep cron — both just need "here's the current list".
//
// Strategy (avoids scanning the whole dtr_entries table):
//   1. Pull the window's day_off cells + day_off soundoffs directly — these
//      seed the candidate guard set (a guard can only ever be flagged if
//      they have a day_off cell OR a day_off soundoff in the window).
//   2. For that candidate set only, pull their 'present' cells in the window
//      (needed for the dayoff_but_present_cell direction) and their FULL
//      sound-off history over a wider lookback (needed so `anchoredWorkDatePHT`
//      can see an open start from before the window — an NS shift that
//      started the night before the window opened).
//   3. Run the pure comparison once candidates + history are assembled.
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  findDayoffDivergences,
  type DivergenceCellInput,
  type DivergenceSoundoffInput,
  type DivergenceKind,
} from './divergence'

export const MAX_ROWS = 2000
// Extra lookback (days) before the window so an 'end' near the window's
// start can still find the open 'start' it closes (an NS shift that began
// the night before the window opened).
const LOOKBACK_DAYS = 7

export type DayoffDivergenceRow = {
  cellId: string
  guardId: string
  guardName: string
  detachmentName: string | null
  workDate: string
  kind: DivergenceKind
  cellStatus: string
  timeIn: string | null
  timeOut: string | null
  hoursWorked: number | null
  source: string | null
}

const CELL_COLUMNS =
  'id, guard_id, detachment_id, work_date, status, time_in, time_out, hours_worked, source, manually_edited_at'

// The anomaly rule only needs which cells conflict (never their clock times / hours / source), so it opts into these.
const CELL_COLUMNS_LEAN = 'id, guard_id, detachment_id, work_date, status, manually_edited_at'

export async function loadDayoffDivergences(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient | any,
  opts: {
    days: number
    /** Anomaly-rule opt-in: select only the columns the comparison reads (time_in / time_out / hours_worked / source
     *  come back null) and skip hand-edited 'present' cells, which findDayoffDivergences never flags. The day_off
     *  seed read stays complete — an edited day_off cell still seeds its guard as a candidate. */
    lean?: boolean
  },
): Promise<{ rows: DayoffDivergenceRow[]; truncated: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  const columns = opts.lean ? CELL_COLUMNS_LEAN : CELL_COLUMNS
  const to = getRequestTodayPHT()
  const from = addDaysPHT(to, -(opts.days - 1))
  const window = phtDayBoundsUtc(from)
  const windowEnd = phtDayBoundsUtc(to)

  // 1. Seed candidates: day_off dtr_entries + day_off soundoffs in the window.
  //    Paged via fetchAllRows — a multi-week window easily exceeds PostgREST's
  //    per-request db-max-rows cap, which would otherwise SILENTLY drop rows
  //    (and with them, conflicts). Ordered so range-paging is deterministic.
  const [dayoffCells, dayoffSoundoffs] = await Promise.all([
    fetchAllRows<DivergenceCellInput>(() =>
      sb
        .from('dtr_entries')
        .select(columns)
        .eq('status', 'day_off')
        .gte('work_date', from)
        .lte('work_date', to)
        .order('work_date', { ascending: true })
        .order('id', { ascending: true }),
    ),
    fetchAllRows<DivergenceSoundoffInput>(() =>
      sb
        .from('guard_soundoffs')
        .select('guard_id, type, submitted_at')
        .eq('type', 'day_off')
        .gte('submitted_at', window.gteUtc)
        .lte('submitted_at', windowEnd.lteUtc)
        .is('deleted_at', null)
        .order('submitted_at', { ascending: true })
        .order('id', { ascending: true }),
    ),
  ])

  const candidateGuardIds = new Set<string>([
    ...dayoffCells.map((c) => c.guard_id),
    ...dayoffSoundoffs.map((s) => s.guard_id),
  ])

  if (candidateGuardIds.size === 0) return { rows: [], truncated: false }

  const guardIds = [...candidateGuardIds]

  // 2. Candidate guards' 'present' cells in the window (chunked .in(), each
  //    chunk paged past the db-max-rows cap — 50 guards × a long window can
  //    exceed one request's worth of rows).
  const presentCells = await selectInChunks<DivergenceCellInput>(guardIds, (chunk) =>
    fetchAllRows<DivergenceCellInput>(() => {
      const q = sb
        .from('dtr_entries')
        .select(columns)
        .eq('status', 'present')
        .gte('work_date', from)
        .lte('work_date', to)
        .in('guard_id', chunk)
      return (opts.lean ? q.is('manually_edited_at', null) : q)
        .order('work_date', { ascending: true })
        .order('id', { ascending: true })
    }).then((rows) => ({ data: rows })),
  )

  const cells: DivergenceCellInput[] = [...dayoffCells, ...presentCells]

  // 3. Candidate guards' FULL sound-off history (start/end/day_off) over the
  //    lookback-extended window, ascending by submitted_at.
  const lookbackFrom = addDaysPHT(from, -LOOKBACK_DAYS)
  const lookbackWindow = phtDayBoundsUtc(lookbackFrom)
  const soundoffs = await selectInChunks<DivergenceSoundoffInput>(guardIds, (chunk) =>
    fetchAllRows<DivergenceSoundoffInput>(() =>
      sb
        .from('guard_soundoffs')
        .select('guard_id, type, submitted_at')
        .in('type', ['start', 'end', 'day_off'])
        .gte('submitted_at', lookbackWindow.gteUtc)
        .lte('submitted_at', windowEnd.lteUtc)
        .in('guard_id', chunk)
        .is('deleted_at', null)
        // Paged past db-max-rows (50 guards × ~5 weeks × 2+/day can exceed one
        // request); the id tiebreaker keeps range-paging deterministic.
        .order('submitted_at', { ascending: true })
        .order('id', { ascending: true }),
    ).then((rows) => ({ data: rows })),
  )
  // selectInChunks runs one query per chunk in parallel — merge results back
  // into a single ascending-by-submitted_at stream (each chunk is already
  // sorted; a stable global sort here handles the multi-chunk merge).
  soundoffs.sort((a, b) => (a.submitted_at < b.submitted_at ? -1 : a.submitted_at > b.submitted_at ? 1 : 0))

  // 4. Run the pure comparison.
  const divergences = findDayoffDivergences(cells, soundoffs)

  const truncated = divergences.length > MAX_ROWS
  const capped = truncated ? divergences.slice(0, MAX_ROWS) : divergences

  // 5. Enrich: guard names + detachment names, chunked.
  const involvedGuardIds = [...new Set(capped.map((d) => d.cell.guard_id))]
  const involvedDetIds = [...new Set(capped.map((d) => d.cell.detachment_id).filter((id): id is string => !!id))]

  const [employees, detachments] = await Promise.all([
    selectInChunks<{ id: string; full_name: string | null }>(involvedGuardIds, (chunk) =>
      sb.from('employees').select('id, full_name').in('id', chunk),
    ),
    selectInChunks<{ id: string; name: string | null }>(involvedDetIds, (chunk) =>
      sb.from('detachments').select('id, name').in('id', chunk),
    ),
  ])

  const nameByGuard = new Map<string, string>(employees.map((e) => [e.id, e.full_name ?? '(no name)']))
  const nameByDet = new Map<string, string>(detachments.map((d) => [d.id, d.name ?? 'Detachment']))

  const rows: DayoffDivergenceRow[] = capped.map(({ cell, kind }) => ({
    cellId: cell.id,
    guardId: cell.guard_id,
    guardName: nameByGuard.get(cell.guard_id) ?? '(unknown guard)',
    detachmentName: cell.detachment_id ? (nameByDet.get(cell.detachment_id) ?? null) : null,
    workDate: cell.work_date,
    kind,
    cellStatus: cell.status,
    timeIn: cell.time_in,
    timeOut: cell.time_out,
    hoursWorked: cell.hours_worked,
    source: cell.source,
  }))

  // 6. Sort by work_date DESC, then guardName.
  rows.sort((a, b) => {
    if (a.workDate !== b.workDate) return a.workDate < b.workDate ? 1 : -1
    return a.guardName.localeCompare(b.guardName)
  })

  return { rows, truncated }
}
