'use server'
import { requireAdmin } from '@/lib/auth'
import { loadAllForExport, type ExportRow } from './export-loader'
import { assertSectionView } from '@/lib/admin-rbac/require'

export async function exportExpiringFilesRows(
  searchParams: Record<string, string | undefined>,
): Promise<ExportRow[]> {
  await requireAdmin()
  await assertSectionView('deployment')
  return loadAllForExport({ searchParams })
}
