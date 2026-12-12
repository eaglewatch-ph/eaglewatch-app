'use server'
// On-demand CSV export. Called from the client when the user clicks
// "Download CSV" — fetches ALL matching rows then, so they aren't shipped
// in the page payload on every render. Independent endpoint → re-checks auth.

import { requireAdmin } from '@/lib/auth'
import { loadAllForExport, type ExportRow } from './export-loader'
import { assertSectionView } from '@/lib/admin-rbac/require'

export async function exportEmployeeRows(
  searchParams: Record<string, string | undefined>,
): Promise<ExportRow[]> {
  await requireAdmin()
  await assertSectionView('human-resources')
  return loadAllForExport({ searchParams })
}
