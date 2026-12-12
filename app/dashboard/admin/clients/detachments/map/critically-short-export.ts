// app/dashboard/admin/clients/detachments/map/critically-short-export.ts
'use server'
// On-demand CSV export of the critically-short (red) sites within the current
// filter — an actionable call-list (gap + Detachment Commander contact). Mirrors
// workforce-export.ts: read-only admin action, clients-view gated.

import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { loadFilteredDetachmentBase } from './map-actions'
import { fillCommanderContacts } from './commander-contacts'
import { rawDetachmentToMapRow } from './pin-record'
import { buildCriticallyShortRows } from './critically-short-rows'
import { todayPHT } from '@/lib/datetime/pht'
import { escapeCsvCell } from '@/lib/csv'

function buildCsvString(rows: string[][]): string {
  return rows.map((row) => row.map(escapeCsvCell).join(',')).join('\n')
}

export type CriticallyShortExportResult = { filename: string; csv: string } | { error: string }

export async function exportCriticallyShortCsv(
  serialized: SerializedFilter,
): Promise<CriticallyShortExportResult> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'clients')) return { error: 'No access' }

  const { filtered } = await loadFilteredDetachmentBase(serialized)
  const rows = filtered.map(rawDetachmentToMapRow)
  // The base loader no longer carries the commander's phone number — the
  // employees column grant closes contact_number to every signed-in user — and
  // this CSV's whole purpose is the call-list, so re-fill it from the
  // service role before building the rows. Without this the 'Commander
  // contact' column is present in the header and empty in every row.
  await fillCommanderContacts(rows, "requireAdmin() + canViewSection(access,'clients') in critically-short-export.ts")
  const csvRows = buildCriticallyShortRows(rows) // filters to health==='red', prepends header

  const csv = buildCsvString(csvRows)
  const filename = `critically-short-${todayPHT()}.csv`
  return { filename, csv }
}
