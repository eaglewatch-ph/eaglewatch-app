import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'

// partial: the rows were already removed/un-enriched but the run could not be marked reverted.
export type RevertOutcome =
  | { ok: true; deleted: number; cleared: number }
  | { error: string; partial?: { deleted: number; cleared: number } }

// Fixed copy (never a raw DB message): the run is still revertible on screen, but reverting
// again would re-null fields that may have been hand-filled since.
export const REVERT_STATUS_FAILED_MESSAGE =
  'The imported rows were removed, but this import could not be marked as reverted. Do not revert it again. Refresh the page, and if it still shows as active, report it.'

// Per-run undo. Created rows are deleted; enriched rows get exactly the fields
// recorded in run.enriched nulled (enrichment only ever filled empties, so
// nulling restores the pre-import state), plus the provenance stamps cleared.
// Safe across runs: a later run never re-fills a field an earlier run filled
// (empty-only), and created rows are keyed by import_row_ref.
export async function revertRun(
  admin: SupabaseClient,
  runId: string,
  actorId: string | null,
): Promise<RevertOutcome> {
  const { data: run, error: loadError } = await (admin as any)
    .from('idof_import_runs')
    .select('id, status, created_entry_ids, enriched')
    .eq('id', runId)
    .maybeSingle()
  if (loadError) {
    console.error('[idof-import] revert: run load failed', { runId, error: loadError })
    return { error: userFacingDbError(loadError, 'Could not load the import run. Please try again.') }
  }
  if (!run) return { error: 'Import run not found' }
  if (run.status !== 'committed' && run.status !== 'failed')
    return { error: `Only committed or failed runs can be reverted (status: ${run.status})` }

  // "Hours changed on a date" splits a line and adds the copy to this run, and that can commit after the read above: handle what is
  // listed, read again, and repeat until a read lists nothing new. A delete waits for the split's row lock, so once a line is gone
  // any split of it has committed and the next read shows its copy.
  const deleted = new Set<string>()
  const cleared = new Set<string>()
  let listed: { created_entry_ids?: string[] | null; enriched?: Record<string, string[]> | null } = run
  for (;;) {
    const ids = (listed.created_entry_ids ?? []).filter((id) => !deleted.has(id))
    const enriched = Object.entries(listed.enriched ?? {}).filter(([id]) => !cleared.has(id))
    if (ids.length === 0 && enriched.length === 0) break

    for (let i = 0; i < ids.length; i += 50) {
      const { error } = await (admin as any).from('idof_entries').delete().in('id', ids.slice(i, i + 50))
      if (error) {
        console.error('[idof-import] revert: delete failed', { runId, error })
        return { error: userFacingDbError(error, 'Could not delete the imported rows — the run was left revertible, try again.') }
      }
    }
    ids.forEach((id) => deleted.add(id))

    for (const [entryId, fields] of enriched) {
      const patch: Record<string, null> = { import_source: null, import_row_ref: null, import_run_id: null }
      for (const f of fields) patch[f] = null
      const { error } = await (admin as any).from('idof_entries').update(patch).eq('id', entryId)
      if (error) {
        console.error('[idof-import] revert: un-enrich failed', { runId, error })
        return { error: userFacingDbError(error, 'Could not undo the import on a row — the run was left revertible, try again.') }
      }
      cleared.add(entryId)
    }

    const { data: again, error: againError } = await (admin as any)
      .from('idof_import_runs')
      .select('created_entry_ids, enriched')
      .eq('id', runId)
      .maybeSingle()
    if (againError || !again) {
      console.error('[idof-import] revert: run re-read failed', { runId, error: againError })
      return { error: userFacingDbError(againError, 'Could not undo the import on a row — the run was left revertible, try again.') }
    }
    listed = again
  }

  // The rows are already gone, so a failed status write must not look like success: retry once,
  // then report it with the counts so the caller can audit what was removed.
  const markReverted = () =>
    (admin as any)
      .from('idof_import_runs')
      .update({ status: 'reverted', reverted_at: new Date().toISOString(), reverted_by: actorId })
      .eq('id', runId)
  let { error: statusError } = await markReverted()
  if (statusError) ({ error: statusError } = await markReverted())
  const counts = { deleted: deleted.size, cleared: cleared.size }
  if (statusError) {
    console.error('[idof-import] revert: status update failed', { runId, error: statusError })
    return { error: REVERT_STATUS_FAILED_MESSAGE, partial: counts }
  }
  return { ok: true, ...counts }
}
