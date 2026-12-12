// app/dashboard/admin/deployment/expiring-files/overview/renewed-copy.ts
//
// Hard / soft copy status for the "Renewed guards" rows and export (doc201_copy_status via lib/doc201/copy-status). A renewed event is a
// guard x document pair, so its copy state is that pair's CURRENT-lane projection row. Server-only helper (no client imports, no 'use server':
// it is not an action). The projection is read per guard in chunks of 50 ids (hard rule h12). Any failure returns null so the caller HIDES the
// column and says so: a failed read must never print "Hard missing" (badges rule).
import { loadCopyStatusForGuards } from '@/lib/doc201/copy-status'
import { cellKey } from '@/lib/doc201/copy-view'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

// A null docKey (an unmapped document type) has no projection row: '' never matches a real doc_key, so its copy reads as "no information", not NBI's.
export const renewedCopyKey = (employeeId: string, docKey: string | null): string => cellKey(employeeId, docKey ?? '')

/** cell key -> the current-lane, active projection row; null when the read failed (distinct from "no row for this pair"). */
export async function loadRenewedCopy(
  supabase: any, pairs: Array<{ employeeId: string }>, today: string,
): Promise<Map<string, CopyStatusRow> | null> {
  const ids = [...new Set(pairs.map((p) => p.employeeId).filter(Boolean))]
  const out = new Map<string, CopyStatusRow>()
  if (ids.length === 0) return out
  try {
    for (const r of await loadCopyStatusForGuards(supabase, ids, today)) {
      if (r.lane === 'current' && r.lane_state === 'active') out.set(renewedCopyKey(r.employee_id, r.doc_key), r)
    }
    return out
  } catch (error) {
    console.error('[doc201] loadRenewedCopy', { error })
    return null
  }
}
