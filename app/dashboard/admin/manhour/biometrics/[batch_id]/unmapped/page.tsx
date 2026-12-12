// app/dashboard/admin/manhour/biometrics/[batch_id]/unmapped/page.tsx
import { notFound } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import UnmappedScanResolver from '../UnmappedScanResolver'

export const metadata = { title: 'Unmapped Scans' }


export const dynamic = 'force-dynamic'

export default async function Page({ params }: { params: Promise<{ batch_id: string }> }) {
  await requireAdmin()
  // Classification axis — mapUnmappedScan pairs requireAdmin with
  // requireSectionEdit('manhour'). Unlike the upload page this one still reads
  // (the list of unmapped scans is worth seeing), so it stays viewable and only
  // the mapping controls drop out.
  const canEdit = canEditSection(await getAdminAccess(), 'manhour')
  const { batch_id } = await params
  const supabase = await createClient()

  const { data: batch } = await (supabase as any)
    .from('biometric_import_batches')
    .select('id, detachment_id, detachments!detachment_id(name)')
    .eq('id', batch_id)
    .maybeSingle()
  if (!batch) notFound()

  const { data: unmapped } = await (supabase as any)
    .from('biometric_unmapped_scans')
    .select('id, guard_code, scanned_at, scan_type, resolution_reason, resolution_status')
    .eq('import_batch_id', batch_id)
    .eq('resolution_status', 'pending')
    .order('scanned_at')

  return (
    <>
      <BreadcrumbName value={batch_id} label={batch.detachments?.name} />
      <UnmappedScanResolver batchId={batch_id} unmapped={(unmapped ?? []) as any} canEdit={canEdit} />
    </>
  )
}
