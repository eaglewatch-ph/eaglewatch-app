// app/dashboard/admin/settings/ci-stats-targets/page.tsx
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import { loadCiTargets } from '@/lib/ci-stats/targets'
import TargetsEditor from './TargetsEditor'

export const metadata = { title: 'Critical Incident Statistics Targets' }

export const dynamic = 'force-dynamic'

export default async function CiStatsTargetsSettingsPage() {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSettings(access)
  const targets = await loadCiTargets()

  return (
    <div className="p-6 max-w-2xl">
      <h1 className="text-xl font-bold text-gray-900 mb-1">Critical Incident Statistics Targets</h1>
      <p className="text-sm text-gray-500 mb-6">
        The service levels the Critical Incident Statistics page measures
        against. They drive the &ldquo;Against targets&rdquo; card, the
        notable-change rules, the &ldquo;past target&rdquo; badge on the
        live board, and the morning digest. Changing one here changes all
        of them.
      </p>
      <TargetsEditor targets={targets} canEdit={canEdit} />
    </div>
  )
}
