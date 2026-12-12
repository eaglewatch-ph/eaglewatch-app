// app/dashboard/admin/settings/uir-stats-targets/page.tsx
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import { loadUirStatsTargets } from '@/lib/uir-stats/targets-server'
import TargetsEditor from './TargetsEditor'

export const metadata = { title: 'UIR Statistics Targets' }

export const dynamic = 'force-dynamic'

export default async function UirStatsTargetsSettingsPage() {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSettings(access)
  const supabase = await createClient()
  const targets = await loadUirStatsTargets(supabase)

  return (
    <div className="p-6 max-w-2xl">
      <h1 className="text-xl font-bold text-gray-900 mb-1">UIR Statistics Targets</h1>
      <p className="text-sm text-gray-500 mb-6">
        The service levels the UIR Statistics page measures against. They drive the
        &ldquo;Against target&rdquo; gauges, the alert line on the pending chart, the
        amber highlight on a Security Assistant carrying too much, and the target
        printed under two of the headline tiles. Changing one here changes all of them.
      </p>
      <TargetsEditor targets={targets} canEdit={canEdit} />
    </div>
  )
}
