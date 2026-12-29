import { unstable_rethrow } from 'next/navigation'
import { PhtDate } from '@/components/datetime/PhtDate'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { getAllowanceReview, type AllowanceReviewResult } from '@/lib/allowance/review'
import { parseReviewFilters } from '@/lib/allowance/review-filters'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import BySupervisorTab from './BySupervisorTab'
import ByClientTab from './ByClientTab'
import AllowanceViewLinks from './ViewLinks'

/** Allowance Review, rendered as the `?view=allowance` tab of the Supervisors
 *  page. The inner By supervisor / By client views use `?tab=` and coexist with
 *  the host `view=allowance` param (e.g. `?view=allowance&tab=by-client`). */
export default async function AllowanceTab({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>
}) {
  const today = getRequestTodayPHT()
  const filters = parseReviewFilters(searchParams, today)

  let review: AllowanceReviewResult | null = null
  try {
    review = await getAllowanceReview(filters.asOf)
  } catch (error) {
    unstable_rethrow(error)
    console.error('[allowance-review] could not read the review', { error })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <p>Compares what each supervisor is paid with the standard for the guards they handle.</p>
        <p className="text-xs">As of <PhtDate ymd={filters.asOf} /></p>
      </div>

      <AllowanceViewLinks tab={filters.tab} />

      {!review ? (
        <LoadFailedAlert what="the allowance review" />
      ) : filters.tab === 'by-client' ? (
        <ByClientTab filters={filters} review={review} today={today} />
      ) : (
        <BySupervisorTab filters={filters} review={review} page={Number(searchParams.page) || 1} today={today} />
      )}
    </div>
  )
}
