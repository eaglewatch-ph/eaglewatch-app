import type { AllowanceReviewResult } from '@/lib/allowance/review'
import { matchesReviewFilter, sortByAbsExcessDesc, type ReviewFilters } from '@/lib/allowance/review-filters'
import TabPager from '../TabPager'
import BySupervisorTable from './BySupervisorTable'
import FiltersBar from './FiltersBar'

const PAGE_SIZE = 50

export default function BySupervisorTab({ filters, review, page, today }: {
  filters: ReviewFilters
  review: AllowanceReviewResult
  page: number
  today: string
}) {
  const { rows, headcountByDet, tiers, clients, cities } = review

  // Filter, sort and page server-side: only this page's rows and headcounts go to the browser.
  const sorted = sortByAbsExcessDesc(rows.filter((r) => matchesReviewFilter(r, filters)))
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE))
  const safePage = Math.min(Math.max(1, Math.floor(page)), pages)
  const shown = sorted.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)
  const headcounts = Object.fromEntries(shown.flatMap((r) => {
    const headcount = headcountByDet.get(r.detachment_id)
    return headcount ? [[r.detachment_id, headcount]] : []
  }))

  return (
    <div className="space-y-3">
      <FiltersBar tab="by-supervisor" clients={clients} cities={cities} today={today} />
      <p className="text-sm text-muted-foreground">
        {sorted.length.toLocaleString('en-PH')} of {rows.length.toLocaleString('en-PH')} supervisor assignments
      </p>
      <BySupervisorTable
        rows={shown}
        headcountByDet={headcounts}
        tiers={tiers}
        page={safePage}
        hasRows={rows.length > 0}
        headcountDate={filters.asOf === today ? undefined : filters.asOf}
      />
      <TabPager view="allowance" page={safePage} pages={pages} />
    </div>
  )
}
