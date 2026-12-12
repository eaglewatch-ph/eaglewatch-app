// app/dashboard/admin/manhour/settings/page.tsx
// Manhour section settings — admin-configurable SLA and other
// crosscheck parameters. `requireAdmin()` proves the ROLE; the classification
// axis is applied separately via canEditSection below (requireAdmin admits any
// admin tier, including one holding a read-only `manhour` classification).
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import Link from 'next/link'
import ManhourSettingsForm from './ManhourSettingsForm'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export const metadata = { title: 'Manhour Settings' }


export const dynamic = 'force-dynamic'

export default async function ManhourSettingsPage() {
  await requireAdmin()
  // Classification axis, computed ONCE here and passed down (never re-derived
  // in the form). saveManhourSettings pairs requireAdmin with
  // requireSectionEdit('manhour'), so a read-only-manhour admin would otherwise
  // get a live Save button that fails on click. requireAdmin() above means
  // every viewer here is an admin, so bare canEditSection is the right
  // narrowing — there is no non-admin pass-through case to preserve.
  const canEdit = canEditSection(await getAdminAccess(), 'manhour')
  const supabase = await createClient()

  const { data: slaRow } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', 'crosscheck_supervisor_response_sla_hours')
    .maybeSingle()

  const currentSlaHours: number = Number(slaRow?.value) || 72

  return (
    <div className="p-6 max-w-xl">
      <div className="flex items-center gap-3 mb-1">
        <Link
          href="/dashboard/admin/manhour"
          className={cn('text-sm text-blue-700 hover:underline inline-flex items-center', TAP_MD)}
        >
          ← Manhour
        </Link>
      </div>
      <h1 className="text-xl font-bold text-gray-900 mb-1">Manhour Settings</h1>
      <p className="text-sm text-gray-500 mb-6">
        Configure the Crosscheck due-process SLA and other manhour parameters.
      </p>
      <ManhourSettingsForm currentSlaHours={currentSlaHours} canEdit={canEdit} />
    </div>
  )
}
