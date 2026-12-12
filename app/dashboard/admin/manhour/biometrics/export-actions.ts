'use server'
// On-demand CSV export for biometric violations — fetched on click (not
// eagerly serialized into the page payload). Independent endpoint → re-checks auth.

import { requireAdmin } from '@/lib/auth'
import { loadAllForExport, type ExportRow } from './export-loader'
import { assertSectionView } from '@/lib/admin-rbac/require'

export async function exportBiometricRows(
  searchParams: Record<string, string | undefined>,
): Promise<ExportRow[]> {
  await requireAdmin()
  await assertSectionView('manhour')
  return loadAllForExport({ searchParams })
}
