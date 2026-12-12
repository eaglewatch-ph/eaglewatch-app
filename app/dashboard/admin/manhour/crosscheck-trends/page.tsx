// app/dashboard/admin/manhour/crosscheck-trends/page.tsx
import { createClient } from '@/lib/supabase/server'
import { runInitialCrosscheckTrend } from '@/lib/manhour/crosscheck-trend-query'
import { CrosscheckTrendView } from '@/components/admin/manhour/CrosscheckTrendView'
import { fetchCrosscheckTrend, resolveLabels } from './actions'
import type { GroupBy } from '@/lib/manhour/crosscheck-trend'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { BiometricsTabs } from '@/components/admin/manhour/BiometricsTabs'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Crosscheck Trends' }


export const dynamic = 'force-dynamic'

export default async function CrosscheckTrendsPage() {
  const todayIso = getRequestTodayPHT()
  const groupBy: GroupBy = 'detachment'

  const supabase = await createClient()
  const { numerator, observed, windowSize, autoExtended, latestViolationDate } = await runInitialCrosscheckTrend(supabase, {
    todayIso, groupBy, detachmentIds: null,
  })
  const labels = await resolveLabels(supabase, groupBy, numerator.map((n) => n.group_key))

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <BiometricsTabs active="trends" />
      <header className="mb-4">
        <h1 className="text-lg font-semibold text-gray-900">Crosscheck Trends</h1>
        <p className="text-sm text-gray-600">
          Biometric violation trends per half-month — which detachments and supervisors are improving vs regressing.
        </p>
      </header>
      <CrosscheckTrendView
        todayIso={todayIso}
        initial={{ numerator, observed, labels }}
        initialGroupBy={groupBy}
        groupByOptions={['detachment', 'supervisor', 'violation_type', 'status']}
        fetcher={fetchCrosscheckTrend}
        linkDetachmentsToBiometrics
        initialWindowSize={windowSize}
        autoExtended={autoExtended}
        latestViolationDate={latestViolationDate}
      />
    </div>
  )
}
