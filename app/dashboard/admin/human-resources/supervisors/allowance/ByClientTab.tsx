import type { AllowanceReviewResult } from '@/lib/allowance/review'
import { buildClientRollups, type ReviewFilters } from '@/lib/allowance/review-filters'
import RollupTable from './RollupTable'
import FiltersBar from './FiltersBar'

export default function ByClientTab({ filters, review, today }: { filters: ReviewFilters; review: AllowanceReviewResult; today: string }) {
  const { rows, clients, cities } = review

  // Pre-filter -> roll up -> non-zero toggle on the TOTALS, pool-aware (shared with the CSV export; E-R4).
  const { rolled, visible } = buildClientRollups(rows, filters)

  return (
    <div className="space-y-3">
      <FiltersBar tab="by-client" clients={clients} cities={cities} today={today} />
      <div className="text-sm text-muted-foreground">
        <p>{visible.length.toLocaleString('en-PH')} of {rolled.length.toLocaleString('en-PH')} clients</p>
        <p>Supervisors: each person is counted once per detachment, or once across a main detachment and its subs.</p>
      </div>
      <RollupTable clients={visible} hasRows={rows.length > 0} />
    </div>
  )
}
