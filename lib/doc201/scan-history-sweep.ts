// lib/doc201/scan-history-sweep.ts
// Daily scan-history sweep (doc201 hard/soft copy, plan R8-3 + the migration-first window of the R8 evidence notes). Completes what a
// purge left half done and stamps what an old app build deleted behind the archive's back:
//   'pending' rows (purge_begin ran): re-run purge_begin (a live reference since then skips the row), remove the storage object when it is still there, then purge_finish (idempotent; the RPC itself
//        refuses the stamp while the object is still in storage.objects, so a stamp never claims a delete that did not happen);
//   'missing' rows (object already gone, no live reference): purge_begin(id, null, 'missing') then purge_finish. begin('missing') is
//        refused while the object exists or a record / pending renewal still points at the path, so a live scan is never stamped.
// The sweep has no signed-in actor: the actor is null (purged_by / purge_requested_by are nullable) and the reason is 'missing' or the
// original request's. Every row is tolerated on its own: one failure never stops the rest (it is retried tomorrow).
// LOGGING (h14): constant messages, allowlisted ids / enums only.
import 'server-only'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

const BUCKET = 'employee-documents'

type Candidate = { history_id: number; kind: 'pending' | 'missing'; file_path: string | null; bucket: string | null; object_exists: boolean; purge_reason: string | null }

export type ScanHistorySweepResult = {
  scanCandidates: number
  scanPurged: number
  scanSkipped: number
  scanErrors: number
}

/** Our own keys are `<employee_id>/…`; refuse anything that could address another bucket path. */
function safePath(p: unknown): p is string {
  return typeof p === 'string' && p.length > 0 && p.length < 500 && !p.startsWith('/') && !p.split('/').includes('..')
}

export async function runScanHistorySweep(sb: AdminClient, opts: { limit?: number; deadlineMs?: number } = {}): Promise<ScanHistorySweepResult> {
  const res: ScanHistorySweepResult = { scanCandidates: 0, scanPurged: 0, scanSkipped: 0, scanErrors: 0 }
  const { data, error } = await sb.rpc('doc201_scan_history_sweep_candidates', { p_limit: opts.limit ?? 200 })
  if (error) throw new Error('doc201_scan_history_sweep_candidates failed')
  const rows = (Array.isArray(data) ? data : []) as Candidate[]
  res.scanCandidates = rows.length

  for (const row of rows) {
    if (opts.deadlineMs != null && Date.now() >= opts.deadlineMs) { res.scanSkipped += 1; continue }
    try {
      if (row.bucket !== BUCKET || !safePath(row.file_path)) { res.scanSkipped++; continue }

      // Both kinds re-run the eligibility check (begin: idempotent on a pending row, locks the path against a concurrent attach) right
      // before anything is deleted: the candidate list is hours old by the time a row is reached, and a record or pending renewal may
      // have taken the path since. 'pending' rows keep their first request's reason.
      const begin = await sb.rpc('doc201_scan_history_purge_begin', {
        p_history_id: row.history_id, p_actor: null, p_reason: row.kind === 'missing' ? 'missing' : (row.purge_reason ?? 'manual'),
      })
      if (begin.error) throw new Error('doc201_scan_history_purge_begin failed')
      const status = (begin.data as { status?: string } | null)?.status
      if (status === 'already_purged') { res.scanPurged++; continue }
      if (status !== 'pending') { res.scanSkipped++; continue }   // live_reference / object_exists / not_found: not ours to stamp / delete

      if (row.kind === 'pending' && row.object_exists) {
        const { error: rmErr } = await sb.storage.from(BUCKET).remove([row.file_path])
        if (rmErr) throw new Error('storage remove failed')
      }

      const fin = await sb.rpc('doc201_scan_history_purge_finish', { p_history_id: row.history_id, p_actor: null })
      if (fin.error) throw new Error('doc201_scan_history_purge_finish failed')
      const fstatus = (fin.data as { status?: string } | null)?.status
      if (fstatus === 'purged' || fstatus === 'already_purged') res.scanPurged++
      else { res.scanSkipped++ }   // object_exists / not_pending / not_found: retried tomorrow
    } catch (e) {
      res.scanErrors++
      console.error('[doc201-scan-history-sweep] row failed', { id: row.history_id, kind: row.kind, error: e })
    }
  }
  return res
}
