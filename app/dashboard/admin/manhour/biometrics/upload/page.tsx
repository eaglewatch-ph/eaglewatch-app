// app/dashboard/admin/manhour/biometrics/upload/page.tsx
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { cn } from '@/lib/utils'
import { FORM_PAGE } from '@/lib/ui/page-width'
import UploadForm from './UploadForm'

export const metadata = { title: 'Biometrics Upload' }


export const dynamic = 'force-dynamic'

export default async function BiometricsUploadPage() {
  await requireAdmin()
  // The whole page exists to write — importBiometricExport is gated on
  // requireSectionEdit('manhour'), so a viewer-but-not-editor bounces back to
  // the batch list rather than picking a file they can never ingest. Same shape
  // as the sibling importer at deployment/expiring-files/import/page.tsx. The
  // server action re-checks; this gate is UX only, not the boundary.
  if (!canEditSection(await getAdminAccess(), 'manhour')) {
    redirect('/dashboard/admin/manhour/biometrics')
  }
  const supabase = await createClient()

  const { data: detachments } = await (supabase as any)
    .from('detachments')
    .select('id, name, timekeeping_mode, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, md_bdo_pattern')
    .eq('timekeeping_mode', 'biometrics')
    .order('name')

  return (
    <div className={cn(FORM_PAGE, 'py-6')}>
      <h1 className="text-2xl font-bold mb-2">Upload CrossChex export</h1>
      <p className="text-stone-600 mb-6 text-sm">
        Select the detachment, the period covered by the export, and the file
        (CSV or .xlsx). Inline ingestion supports up to 50,000 rows; split
        larger exports by week. An old Excel (.xls) export must first be saved
        as .xlsx or CSV (File → Save As).
      </p>
      <UploadForm detachments={detachments ?? []} />
    </div>
  )
}
