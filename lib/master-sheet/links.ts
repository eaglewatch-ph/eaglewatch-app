import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { LinkRow } from './import-plan'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = any

/**
 * Every link row, in pages. A sheet row can link several sites, so sheet_row_id is no longer unique: the table's own `id` is the paging
 * tiebreak, or a two-site row straddling a page boundary could come back twice and lose its other site.
 */
export function loadAllLinks(sb: Client): Promise<LinkRow[]> {
  return fetchAllRows<LinkRow>(() => sb.from('master_sheet_links').select('sheet_row_id, detachment_id, skip_reason'), 1000, { tiebreak: 'id' })
}
