'use server'
// On-demand CSV export. Called from the client when the user clicks
// "Download CSV (all matching)": takes the queue's current serialized filter (the
// value "select all matching" uses) and reads every movement it matches through
// the same filter path, up to 5,000 rows (newest first). Independent endpoint, so
// it re-checks auth.

import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { requireAdmin } from '@/lib/auth'
import { assertSectionView } from '@/lib/admin-rbac/require'
import { loadGmMatchingForExport, type GmExportResult } from '@/lib/movements/export-selection'
import { createClient } from '@/lib/supabase/server'

export async function exportGuardMovementRows(filter: SerializedFilter): Promise<GmExportResult> {
  await requireAdmin()
  await assertSectionView('deployment')
  return loadGmMatchingForExport(await createClient(), filter)
}
