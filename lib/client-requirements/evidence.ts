import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { loadAllLinks } from '@/lib/master-sheet/links'
import { loadUniformCanon } from '@/lib/master-sheet/load-inputs'
import { loadLatestRun } from '@/lib/master-sheet/snapshot'
import { createAdminClient } from '@/lib/supabase/admin'
import { REQUIREMENT_COLUMNS } from './fields'
import { toRequirementValues } from './resolve'
import { sheetRowsByDetachment, type DetachmentRequirementRow } from './suggest'

const COLS = ['id', 'name', 'client_id', ...REQUIREMENT_COLUMNS].join(', ')

/**
 * The active detachments (of one client, or all) and each one's row from the latest successful sheet read. Every read throws on an error.
 * The caller must already have checked that the viewer may view Clients: the uniform option list is read with the service role.
 */
export async function loadRequirementEvidence(sb: SupabaseClient, clientId?: string) {
  const [rows, links, latest, uniformCanon] = await Promise.all([
    fetchAllRows<Record<string, unknown>>(() => {
      const q = sb.from('detachments').select(COLS).in('status', [...DETACHMENT_ACTIVE_STATUSES])
      return clientId ? q.eq('client_id', clientId) : q
    }),
    loadAllLinks(sb),
    loadLatestRun(sb),
    loadUniformCanon(createAdminClient()),
  ])
  const dets: DetachmentRequirementRow[] = rows.map((r) => ({
    id: r.id as string, name: r.name as string, client_id: (r.client_id as string | null) ?? null, ...toRequirementValues(r),
  }))
  return { dets, sheet: sheetRowsByDetachment(latest.rows, links), uniformCanon }
}
