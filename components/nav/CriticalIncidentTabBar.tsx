'use client'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { TAP_MD } from '@/lib/ui/tap-target'

const BASE = '/dashboard/reports/securityassistant/critical-incident'
const TABS = [
  { label: 'Incidents', href: BASE, exact: true },
  { label: 'Statistics', href: `${BASE}/stats`, exact: false, needsStats: true },
]

/** `canSeeStats` gates the Statistics tab because the stats route gates itself
 *  with requireSaSupervisorOrAdminPage(), which bounces a plain guard (no
 *  sa/supervisor/admin role) to /dashboard. Supervisors and SAs can both reach it now — a
 *  supervisor sees their own detachments' incidents, RLS-scoped (D16) — but a
 *  guard who only ever reaches the list via a shared-case link must not see a
 *  tab that bounces them away. A link nobody may follow is worse
 *  than no link: hide it rather than letting it fail. */
export default function CriticalIncidentTabBar({ isAdmin = false, canSeeStats = false, incidentsHref = BASE }: {
  isAdmin?: boolean
  canSeeStats?: boolean
  /** The supervisors portal's copy of the list points "Incidents" at itself. */
  incidentsHref?: string
}) {
  const pathname = usePathname()
  return (
    <div className="border-b border-gray-200 bg-white px-4 md:px-6">
      <div className="-mb-px flex items-center gap-0.5 overflow-x-auto">
        {TABS.filter((tab) => canSeeStats || !tab.needsStats).map((tab) => {
          const href = tab.exact ? incidentsHref : tab.href
          const active = tab.exact ? pathname === href.split('?')[0] || (pathname.startsWith(tab.href + '/') && !pathname.startsWith(`${BASE}/stats`)) : pathname.startsWith(tab.href)
          return (
            <Link key={tab.href} href={href} aria-current={active ? 'page' : undefined}
              className={`${TAP_MD} inline-flex items-center whitespace-nowrap border-b-2 px-4 py-3 text-sm font-medium transition-colors ${active ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:border-gray-300 hover:text-gray-800'}`}>
              {tab.label}
            </Link>
          )
        })}
        {isAdmin && (
          <Link href="/dashboard/admin/reports/share-links?tab=ci" className={`${TAP_MD} ml-auto inline-flex items-center whitespace-nowrap px-4 py-3 text-sm font-medium text-gray-500 hover:text-blue-700`}>
            Share Links →
          </Link>
        )}
      </div>
    </div>
  )
}
