// app/dashboard/admin/manhour/biometrics/page.tsx
import Link from 'next/link'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { exportColumns, exportFilename } from './export-loader'
import { exportBiometricRows } from './export-actions'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import BiometricsAuditTable, { type BiometricBatchRow } from './BiometricsAuditTable'
import { BiometricsTabs } from '@/components/admin/manhour/BiometricsTabs'
import { BIOMETRICS_AUDIT_PATH, isDetachmentId } from '@/lib/manhour/biometrics-links'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Biometrics Audit' }


export const dynamic = 'force-dynamic'

export default async function BiometricsLandingPage({
  searchParams,
}: {
  searchParams?: Promise<{ batch?: string; det?: string; status?: string }>
}) {
  await requireAdmin()
  // Classification axis. The Upload CSV link leads to a write-only page that
  // now bounces a read-only-manhour admin (importBiometricExport is gated on
  // requireSectionEdit('manhour')), so hide the link rather than send them to a
  // redirect. The CSV / PDF exports beside it stay live — they are reads.
  const canEdit = canEditSection(await getAdminAccess(), 'manhour')
  const supabase = await createClient()
  const sp = await searchParams

  // ?det= narrows the list to one detachment's uploads (every batch belongs to
  // exactly one detachment). Crosscheck Trends and the Manhour overview link
  // here with it; the CSV / PDF exports already honour the same param.
  const detParam = sp?.det
  const detFilter = isDetachmentId(detParam) ? detParam : null
  const detFilterName = detFilter
    ? ((await (supabase as any).from('detachments').select('name').eq('id', detFilter).maybeSingle()).data?.name ?? null)
    : null

  let batchQuery = (supabase as any)
    .from('biometric_import_batches')
    .select(`
      id, period_start, period_end, status, uploaded_at,
      row_count, dedup_event_count, violation_count, unmapped_count,
      detachment_id,
      detachments!detachment_id(name)
    `)
    .order('uploaded_at', { ascending: false })
    .limit(50)
  if (detFilter) batchQuery = batchQuery.eq('detachment_id', detFilter)
  const { data: batches } = await batchQuery

  const batchRows: BiometricBatchRow[] = (batches ?? []).map((b: any) => ({
    id: b.id,
    detachmentName: b.detachments?.name ?? null,
    periodStart: b.period_start,
    periodEnd: b.period_end,
    rowCount: b.row_count,
    eventCount: b.dedup_event_count,
    violationCount: b.violation_count,
    unmappedCount: b.unmapped_count,
    status: b.status,
    uploadedAt: b.uploaded_at,
  }))

  const exportParams = (sp ?? {}) as Record<string, string | undefined>

  const pdfQs = new URLSearchParams()
  for (const k of ['batch', 'det', 'status'] as const) {
    const v = sp?.[k]
    if (v) pdfQs.set(k, String(v))
  }
  const pdfHref = `/dashboard/admin/manhour/biometrics/export-pdf${pdfQs.toString() ? `?${pdfQs}` : ''}`

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <BiometricsTabs active="audit" />
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-bold">Biometrics Audit</h1>
        <div className="flex items-center gap-2">
          <ListExportMenu
            label="Biometrics Audit"
            csv={{
              filename: `${exportFilename}-${getRequestTodayPHT()}.csv`,
              columns: exportColumns,
              fetchRows: exportBiometricRows.bind(null, exportParams),
            }}
            pdfHref={pdfHref}
          />
          {canEdit && (
            <Link
              href="/dashboard/admin/manhour/biometrics/upload"
              className={cn('px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 inline-flex items-center', TAP_MD)}
            >
              Upload CSV
            </Link>
          )}
        </div>
      </div>
      {detFilter && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="inline-flex items-center rounded-full bg-indigo-50 px-2.5 py-0.5 text-indigo-800 ring-1 ring-indigo-200">
            Detachment: {detFilterName ?? 'Unknown detachment'}
          </span>
          <Link href={BIOMETRICS_AUDIT_PATH} className={cn('inline-flex items-center text-indigo-600 hover:underline', TAP_MD)}>
            Show all detachments
          </Link>
        </div>
      )}
      <BiometricsAuditTable
        rows={batchRows}
        emptyState={detFilter ? 'No uploads for this detachment yet.' : undefined}
      />
    </div>
  )
}
