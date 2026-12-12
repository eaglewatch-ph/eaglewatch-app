import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { autoPairExact } from './auto-pair'
import { computeDifferences } from './diff'
import { loadCheckInputs } from './load-inputs'
import { failureKind, failureText, readAndSnapshot } from './snapshot'
import { MasterSheetReadError, type SheetRow } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export type CheckResult = { runId: string; open: number; resolved: number } | { skipped: true; reason: string }

const KEEP_DAYS = 30

/**
 * One daily check: claim (whole-check exclusion) -> read the tab into the claimed run -> auto-pair the exact name matches -> load the app side in full -> compute -> publish
 * atomically (newest wins) -> prune saved reads older than 30 days. Any failure marks the CHECK failed and rethrows, and the previously
 * published differences stay as they were (publication is one database transaction, the last step). A claim that finds another check running,
 * or a publish refused because a newer check already published, is `skipped`, never a failure.
 */
export async function runMasterSheetCheck(sb: AdminClient, trigger: 'cron' | 'manual', userId: string | null, todayPht: string): Promise<CheckResult> {
  const { data: claimed, error: claimErr } = await sb.rpc('claim_master_sheet_check', { p_trigger: trigger, p_user: userId })
  if (claimErr) throw new MasterSheetReadError('save-failed', 'Could not start the check')
  if (!claimed) return { skipped: true, reason: 'running' }
  const runId = claimed as string

  let readDone = false
  try {
    await readAndSnapshot(sb, trigger, userId, { runId })
    readDone = true
    const rows = await loadRows(sb, runId)
    // Pair the strict exact matches of THIS read first, so the compare below already covers the newly paired sites. Never fails the check.
    await autoPairExact(sb, runId, rows)
    const inputs = await loadCheckInputs(sb, todayPht)
    const diffs = computeDifferences({ rows, todayPht, ...inputs })
    const payload = diffs.map((d) => ({
      sheet_row_id: d.sheetRowId, detachment_id: d.detachmentId, kind: d.kind, field: d.field, sheet_value: d.sheetValue, app_value: d.appValue, contributors: d.contributors ?? null,
    }))
    const { data: pub, error: pubErr } = await sb.rpc('publish_master_sheet_check', { p_run_id: runId, p_diffs: payload })
    if (pubErr) throw new MasterSheetReadError('save-failed', 'Could not publish the check')
    const res = pub as { published?: boolean; open?: number; resolved?: number; reason?: string }
    if (!res.published) return { skipped: true, reason: res.reason ?? 'refused' }
    // Housekeeping: never fails the check that just published.
    const { error: pruneErr } = await sb.rpc('prune_master_sheet_runs', { p_keep_days: KEEP_DAYS })
    if (pruneErr) console.error('[master-sheet] prune failed', { runId, code: pruneErr.code })
    return { runId, open: res.open ?? 0, resolved: res.resolved ?? 0 }
  } catch (e) {
    // A failed read has already saved its own text and kind (and logged); anything later gets a fixed text and its own log line.
    if (readDone) console.error('[master-sheet] check failed after the read', { runId, kind: failureKind(e), error: e })
    const { error: markErr } = await sb
      .from('master_sheet_runs')
      .update({ check_outcome: 'failed', ...(readDone ? { error: 'The check could not finish. Try again.', error_kind: failureKind(e) } : { error: failureText(e), error_kind: failureKind(e) }) })
      .eq('id', runId)
      .eq('check_outcome', 'running')
    if (markErr) console.error('[master-sheet] could not mark the check failed', { runId, code: markErr.code })
    throw e
  }
}

async function loadRows(sb: AdminClient, runId: string): Promise<SheetRow[]> {
  const raw = await fetchAllRows<{ row_number: number; data: SheetRow }>(
    () => sb.from('master_sheet_rows').select('row_number, data').eq('run_id', runId),
    1000,
    { tiebreak: 'row_number' },
  )
  return raw.map((r) => r.data)
}
