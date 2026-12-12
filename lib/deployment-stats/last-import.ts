// lib/deployment-stats/last-import.ts
//
// The "Last import" strip under the statistics tab bar (PR 5a, P14): which roster import the numbers rest on, how
// far coverage reaches, and how many days still await. Same wording as the tabs' own notes (it reuses
// `importRunsForSpan` / `formatDayMonth` / `importChangesHref`). `lastImportSummary` is pure; `loadLastImport` is the
// server reader and never throws (a strip must not block a tab).
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { addDaysPHT, eachDayPHT } from '@/lib/datetime/pht'
import { awaitingDaySet } from './chart-data'
import { coveredPrefixThrough } from './covered'
import { formatDayMonth, importChangesHref, importRunsForSpan } from './import-explain'
import { MISSING_COLUMN_CODES, MISSING_TABLE_CODES, hasCode } from './schema-errors'
import type { ImportStateRow } from './types'

export type LastImportSummary = {
  runDay: string
  windowEnd: string
  /** The last day of the contiguous covered run from the strip window's first day; null when that first day awaits. */
  coveredThrough: string | null
  /** EVERY awaiting day in the strip window, internal gaps included. */
  awaitingDays: number
  text: string
  changesHref: string
}

/** The strip looks at the 35 days ending yesterday, independent of any import's own window. */
const STRIP_DAYS = 35

/**
 * `rows` = the import-state rows of the 35 days ending yesterday (`today` − 1). Null when the window has no covered
 * day (and when it has no rows at all: a non-admin viewer, a database before the zero floor).
 */
export function lastImportSummary(rows: ImportStateRow[], today: string): LastImportSummary | null {
  const yesterday = addDaysPHT(today, -1)
  const windowStart = addDaysPHT(yesterday, -(STRIP_DAYS - 1))
  const inWindow = rows.filter((r) => r.day >= windowStart && r.day <= yesterday)
  const runs = importRunsForSpan(inWindow, { from: windowStart, to: yesterday })
  const latest = runs[runs.length - 1]
  if (!latest) return null

  const awaiting = awaitingDaySet(inWindow)
  let awaitingDays = 0
  for (const d of eachDayPHT(windowStart, yesterday)) if (awaiting.has(d)) awaitingDays += 1
  const coveredThrough = coveredPrefixThrough(windowStart, yesterday, awaiting)

  const windowEnd = latest.windowEnd ?? latest.runDay
  const parts = [
    `Last roster import: sheet of ${formatDayMonth(windowEnd)}${latest.runDay !== windowEnd ? `, imported ${formatDayMonth(latest.runDay)}` : ''}`,
  ]
  if (coveredThrough) parts.push(`covered through ${formatDayMonth(coveredThrough)}`)
  parts.push(awaitingDays === 0 ? 'nothing awaiting' : `${awaitingDays} day${awaitingDays === 1 ? '' : 's'} awaiting`)

  return {
    runDay: latest.runDay,
    windowEnd,
    coveredThrough,
    awaitingDays,
    text: parts.join(' · '),
    changesHref: importChangesHref(latest.runDay),
  }
}

type RawRow = {
  day: string
  awaiting: boolean
  run_day: string | null
  window_start: string | null
  batch_events: string | number | null
  batch_returns: string | number | null
  window_end?: string | null
  first_run_day?: string | null
}

const BASE_COLUMNS = 'day, awaiting, run_day, window_start, batch_events, batch_returns'

/** The strip's reader: 35 rows at most, so one request (no paging). Takes the client so a caller outside a request
 *  (or a test) can pass its own; defaults to the cookie client, where RLS hands a non-admin-tier viewer no rows.
 *  Returns null on any failure, logging a constant message only (h14). */
export async function loadLastImport(today: string, sb?: SupabaseClient): Promise<LastImportSummary | null> {
  try {
    const yesterday = addDaysPHT(today, -1)
    const windowStart = addDaysPHT(yesterday, -(STRIP_DAYS - 1))
    const client = sb ?? (await createClient())
    const read = (cols: string) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (client as any).from('deployment_stat_import_state').select(cols).gte('day', windowStart).lte('day', yesterday)

    // The app deploys before the window-columns migration (D10): without them the window reads as ending on the run day.
    let res = await read(`${BASE_COLUMNS}, window_end, first_run_day`)
    if (res.error && hasCode(res.error, MISSING_COLUMN_CODES)) res = await read(BASE_COLUMNS)
    if (res.error) {
      if (!hasCode(res.error, MISSING_TABLE_CODES)) console.error('[last-import] read failed')
      return null
    }
    const rows: ImportStateRow[] = ((res.data ?? []) as RawRow[]).map((r) => ({
      day: r.day,
      awaiting: r.awaiting,
      run_day: r.run_day,
      window_start: r.window_start,
      batch_events: r.batch_events == null ? null : Number(r.batch_events),
      batch_returns: r.batch_returns == null ? null : Number(r.batch_returns),
      ...(r.window_end ? { window_end: r.window_end } : {}),
      ...(r.first_run_day ? { first_run_day: r.first_run_day } : {}),
    }))
    return lastImportSummary(rows, today)
  } catch {
    console.error('[last-import] read failed')
    return null
  }
}
