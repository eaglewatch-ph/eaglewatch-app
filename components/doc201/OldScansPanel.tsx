// components/doc201/OldScansPanel.tsx
// Replaced 201 scans past the retention period (owner extra f). Shared by the "Old Scans" tab of 201 Files Audit (h2) and the Human Resources
// Old Scans page (h1). The loader RPC runs on the service role, so the panel checks the Human Resources section view ITSELF before calling it
// (defence in depth: the Deployment layout alone would let a Deployment-only admin in); removing a scan needs 201 edit rights, checked here.
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canViewOldScans } from '@/lib/doc201/old-scans-access'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { createAdminClient } from '@/lib/supabase/admin'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { DOC201_SCAN_RETENTION_YEARS, RETENTION_BATCH_MAX } from '@/lib/doc201/scan-retention'
import ScanRetentionList, { type ScanRetentionRow } from '@/components/doc201/ScanRetentionList'

export default async function OldScansPanel({ headingLevel = 'h2' }: { headingLevel?: 'h1' | 'h2' }) {
  const Heading = headingLevel
  if (!canViewOldScans(await getAdminAccess())) {
    return <p className="text-sm text-zinc-600">You do not have access to the old scans list.</p>
  }
  const canRemove = (await requireDocumentEdit()).ok
  // Service role after the HR view check above because the loader is closed to sessions; the list shows only past-retention rows.
  const admin = createAdminClient() as any
  const { data, error } = await admin.rpc('doc201_scan_retention_candidates', {
    p_today: getRequestTodayPHT(), p_years: DOC201_SCAN_RETENTION_YEARS, p_limit: RETENTION_BATCH_MAX * 4, p_offset: 0,
  })
  const list = (Array.isArray(data) ? data : []) as Array<Record<string, any>>
  const rows: ScanRetentionRow[] = list.map((r) => ({
    historyId: Number(r.history_id), guardName: r.guard_name ?? null, guardCode: r.guard_code ?? null, docLabel: String(r.doc_label ?? 'Document'),
    forExpiry: r.for_expiry ?? null, fileSize: r.file_size == null ? null : Number(r.file_size), supersededAt: String(r.superseded_at),
  }))
  return (
    <div className="max-w-5xl">
      <Heading className="text-lg font-semibold mb-1">Old Scans</Heading>
      <p className="text-sm text-zinc-600 mb-4">
        Replaced 201 scans older than {DOC201_SCAN_RETENTION_YEARS} years. The daily check only counts them; a scan is deleted only when you remove it here.
      </p>
      {error
        ? <p className="text-sm text-red-700">Could not load the list — try again.</p>
        : <ScanRetentionList rows={rows} total={Number(list[0]?.total_count ?? 0)} years={DOC201_SCAN_RETENTION_YEARS} canRemove={canRemove} />}
    </div>
  )
}
