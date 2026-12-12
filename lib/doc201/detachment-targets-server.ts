// lib/doc201/detachment-targets-server.ts
// Service-role reads of the per-detachment 201 backlog targets.
//
// Service-role for the same reason backlog-target-server.ts is: the table's RLS
// is admin-only (mirroring `app_settings`), so a caller-supplied server client
// returns [] — not an error — for any non-admin session, and the Target row
// would quietly vanish for some viewers rather than fail. The values are not
// sensitive (an integer and a month per site, beside figures the page already
// renders).
//
// Every failure resolves to "no targets": a missing target just means the
// section renders as it did before targets existed. It must never take a tab
// down.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import {
  asBacklogTarget, indexDetachmentTargets, resolveDetachmentTargetRow,
  type Doc201DetachmentTargetRow,
} from './detachment-targets'
import type { Doc201BacklogTarget } from './backlog-target'

const SELECT = 'detachment_id, target_value, target_month, updated_at'

/** Every target, keyed by detachment id. ~244 rows at the very most (one per
 *  detachment), but paged anyway: PostgREST's 1000-row cap is a silent
 *  truncation, and `detachment_id` is the PK so the ordering is already total. */
export async function loadDetachmentTargets(): Promise<Map<string, Doc201DetachmentTargetRow>> {
  try {
    const sb = createAdminClient()
    const rows = await fetchAllRows<any>(
      () => (sb as any).from('doc201_detachment_targets').select(SELECT)
        .order('detachment_id', { ascending: true }),
      1000,
      { tiebreak: ['detachment_id'] },
    )
    return indexDetachmentTargets(rows)
  } catch (err) {
    console.error('[doc201] loadDetachmentTargets', err)
    return new Map()
  }
}

/** One site's target, in the shared shape so it folds through
 *  `backlogTargetStatus` exactly like the company-wide one. */
export async function loadDetachmentTarget(detachmentId: string): Promise<Doc201BacklogTarget | null> {
  try {
    const sb = createAdminClient()
    const { data, error } = await (sb as any)
      .from('doc201_detachment_targets')
      .select(SELECT)
      .eq('detachment_id', detachmentId)
      .maybeSingle()
    if (error) {
      console.error('[doc201] loadDetachmentTarget', { error })
      return null
    }
    return asBacklogTarget(resolveDetachmentTargetRow(data))
  } catch {
    return null
  }
}
