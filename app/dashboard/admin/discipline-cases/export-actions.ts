'use server'

import { headers } from 'next/headers'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadAllForExport, type DisciplineExportResult, type ExportScope } from './export-loader'

export async function exportDisciplineRows(
  searchParams: Record<string, string | undefined>,
  scope: ExportScope = 'all',
): Promise<DisciplineExportResult> {
  await requireAdminSection('discipline')
  const h = await headers()
  const host = h.get('x-forwarded-host') ?? h.get('host')
  const origin = host ? `${h.get('x-forwarded-proto') ?? 'https'}://${host}` : ''
  return loadAllForExport({ searchParams, scope, origin })
}
