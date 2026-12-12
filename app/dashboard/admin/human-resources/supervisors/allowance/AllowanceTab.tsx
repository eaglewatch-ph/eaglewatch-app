import Link from 'next/link'
import { parseReviewFilters, serializeReviewFilters, type ReviewFilters, type ReviewTab } from '@/lib/allowance/review-filters'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import BySupervisorTab from './BySupervisorTab'
import ByClientTab from './ByClientTab'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const SUPERVISORS_PATH = '/dashboard/admin/human-resources/supervisors'

/** Allowance Review, rendered as the `?view=allowance` tab of the Supervisors
 *  page. The inner By Supervisor / By Client tabs use `?tab=` and coexist with
 *  the host `view=allowance` param (e.g. `?view=allowance&tab=by-client`). */
export default async function AllowanceTab({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>
}) {
  const today = getRequestTodayPHT()
  const filters = parseReviewFilters(searchParams, today)

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <p className="text-sm text-gray-500">
          Cross-detachment supervisor allowance health. Live-computed from IDOF headcount.
        </p>
        <p className="text-xs text-gray-400">As of {filters.asOf}</p>
      </div>

      <nav aria-label="Allowance Review views" className="border-b border-gray-200">
        <ul className="flex gap-2">
          <TabLink href={allowanceTabHref(filters, 'by-supervisor', today)} active={filters.tab === 'by-supervisor'}>
            By Supervisor
          </TabLink>
          <TabLink href={allowanceTabHref(filters, 'by-client', today)} active={filters.tab === 'by-client'}>
            By Client
          </TabLink>
        </ul>
      </nav>

      {filters.tab === 'by-supervisor' && <BySupervisorTab filters={filters} />}
      {filters.tab === 'by-client' && <ByClientTab filters={filters} />}
    </div>
  )
}

function TabLink({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <li>
      <Link
        href={href}
        aria-current={active ? 'page' : undefined}
        className={cn(TAP_MD, `inline-flex items-center px-4 py-2 text-sm border-b-2 -mb-px transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-t ${
          active
            ? 'border-blue-600 text-blue-700 font-semibold'
            : 'border-transparent text-gray-600 hover:text-gray-900'
        }`)}
      >
        {children}
      </Link>
    </li>
  )
}

/** Build an inner-tab href that preserves `view=allowance` + current filters. */
function allowanceTabHref(filters: ReviewFilters, tab: ReviewTab, today: string): string {
  const params = new URLSearchParams({ view: 'allowance' })
  for (const [k, v] of Object.entries(serializeReviewFilters({ ...filters, tab }, today))) {
    params.set(k, v)
  }
  return `${SUPERVISORS_PATH}?${params.toString()}`
}
