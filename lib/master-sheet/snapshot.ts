import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { fetchJobSpecsValues } from './google'
import { parseJobSpecs } from './parse'
import { MasterSheetAccessError, MasterSheetConfigError, MasterSheetLayoutError, MasterSheetReadError, type ReadErrorKind, type SheetRow } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export type RunRow = {
  id: string
  trigger: 'cron' | 'manual' | 'import'
  triggered_by: string | null
  started_at: string
  finished_at: string | null
  outcome: 'running' | 'ok' | 'failed'
  row_count: number | null
  error: string | null
  kind: 'read' | 'check'
  error_kind: ReadErrorKind | null
  check_outcome: 'running' | 'ok' | 'failed' | null
  published_at: string | null
}

const RUN_COLS = 'id, trigger, triggered_by, started_at, finished_at, outcome, row_count, error, kind, error_kind, check_outcome, published_at'

/** Which step of the read broke, from the fixed set the run row stores (the text staff see does not change). */
export function failureKind(e: unknown): ReadErrorKind {
  if (e instanceof MasterSheetConfigError) return 'not-configured'
  if (e instanceof MasterSheetAccessError) return 'access-denied'
  if (e instanceof MasterSheetLayoutError) return 'layout-changed'
  if (e instanceof MasterSheetReadError) return e.kind
  return 'unknown'
}

/** The message saved on a failed run (shown to staff): ours verbatim, anything else a fixed text. */
export function failureText(e: unknown): string {
  if (e instanceof MasterSheetAccessError || e instanceof MasterSheetConfigError || e instanceof MasterSheetLayoutError) return e.message
  return 'Could not read the sheet (Google did not answer as expected). Try again.'
}

/**
 * Reads the tab and saves the run + its parsed rows with the service-role client. Without `opts.runId` it inserts a new run
 * (kind 'read'); with it, it fills a run another step already claimed. A failure records `failed` + the error and rethrows;
 * no partial rows are kept for a failed run.
 */
export async function readAndSnapshot(
  sb: AdminClient,
  trigger: 'cron' | 'manual' | 'import',
  userId: string | null,
  opts: { runId?: string } = {},
): Promise<{ runId: string; rows: SheetRow[]; problems: string[] }> {
  let runId = opts.runId
  if (!runId) {
    const { data, error } = await sb.from('master_sheet_runs').insert({ trigger, triggered_by: userId, kind: 'read' }).select('id').single()
    if (error || !data) throw new MasterSheetReadError('save-failed', 'Could not start a sheet read')
    runId = data.id as string
  }
  try {
    const values = await fetchJobSpecsValues()
    const { rows, problems } = parseJobSpecs(values)
    const inserts = rows.map((r) => ({ run_id: runId, row_number: r.rowNumber, sheet_row_id: r.rowId, is_live: r.isLive, name: r.name, data: r }))
    for (let i = 0; i < inserts.length; i += 200) {
      const { error } = await sb.from('master_sheet_rows').insert(inserts.slice(i, i + 200))
      if (error) throw new MasterSheetReadError('save-failed', 'Could not save the sheet rows')
    }
    // Only a run still 'running' can finish: a takeover marks an expired claim failed and deletes its rows, so a late finish must not make the partial rest 'ok'.
    const { data: done, error: doneErr } = await sb.from('master_sheet_runs').update({ outcome: 'ok', finished_at: new Date().toISOString(), row_count: rows.length, error: null }).eq('id', runId).eq('outcome', 'running').select('id')
    if (doneErr || !done?.length) throw new MasterSheetReadError('save-failed', 'Could not finish the sheet read')
    return { runId, rows, problems }
  } catch (e) {
    const errorKind = failureKind(e)
    // ONE line per failed read: a constant message, the run id, the fixed kind and the Error object itself (never its text).
    console.error('[master-sheet] sheet read failed', { runId, kind: errorKind, error: e })
    // ONE database step fails the run (only while it is still 'running') and drops its rows. The worker never deletes rows itself: if this call is lost
    // or errors, a read left 'running' is swept with its rows by the next takeover / prune, and an 'ok' write still in flight keeps the rows it counted.
    const { error: failErr } = await sb.rpc('fail_master_sheet_read', { p_run_id: runId, p_error: failureText(e), p_kind: errorKind })
    if (failErr) console.error('[master-sheet] could not fail the read', { runId, code: failErr.code })
    throw e
  }
}

/** The newest run, the newest successful one, and the parsed rows of that successful run. */
export async function loadLatestRun(sb: AdminClient): Promise<{ run: RunRow | null; lastOk: RunRow | null; rows: SheetRow[] }> {
  const { data: latest, error: e1 } = await sb.from('master_sheet_runs').select(RUN_COLS).order('run_seq', { ascending: false }).limit(1)
  if (e1) throw new Error('Could not load the sheet runs')
  const { data: ok, error: e2 } = await sb.from('master_sheet_runs').select(RUN_COLS).eq('outcome', 'ok').order('run_seq', { ascending: false }).limit(1)
  if (e2) throw new Error('Could not load the sheet runs')
  const lastOk = (ok?.[0] ?? null) as RunRow | null
  if (!lastOk) return { run: (latest?.[0] ?? null) as RunRow | null, lastOk: null, rows: [] }
  return { run: (latest?.[0] ?? null) as RunRow | null, lastOk, rows: await loadRunRows(sb, lastOk.id) }
}

/** The parsed rows saved by ONE run (e.g. the check that published the differences a page shows). */
export async function loadRunRows(sb: AdminClient, runId: string): Promise<SheetRow[]> {
  const rowsRaw = await fetchAllRows<{ row_number: number; data: SheetRow }>(
    () => sb.from('master_sheet_rows').select('row_number, data').eq('run_id', runId),
    1000,
    { tiebreak: 'row_number' },
  )
  return rowsRaw.map((r) => r.data)
}
