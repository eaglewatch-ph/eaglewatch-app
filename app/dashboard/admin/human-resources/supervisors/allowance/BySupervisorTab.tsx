import { getAllowanceReview } from '@/lib/allowance/review'
import { matchesReviewFilter, sortByAbsExcessDesc, type ReviewFilters } from '@/lib/allowance/review-filters'
import BySupervisorTable from './BySupervisorTable'
import FiltersBar from './FiltersBar'

export default async function BySupervisorTab({ filters }: { filters: ReviewFilters }) {
  const { rows, headcountByDet, tiers, clients, cities } = await getAllowanceReview(filters.asOf)

  // Filter + sort server-side so SSR is fully computed (snappy print + share-link).
  const filtered = rows.filter((r) =>
    matchesReviewFilter(
      {
        client_id: r.client_id,
        city: r.city,
        position: r.position,
        excess_lacking: r.excess_lacking,
      },
      filters,
    ),
  )
  const sorted = sortByAbsExcessDesc(filtered)

  return (
    <div className="space-y-4">
      <FiltersBar filters={filters} clients={clients} cities={cities} />
      <div className="text-xs text-gray-500">
        Showing <span className="font-semibold text-gray-900">{sorted.length}</span> of {rows.length} (detachment, supervisor) rows
        {filters.nonzeroOnly && ' with non-zero Excess/Lacking'}.
      </div>
      <BySupervisorTable
        rows={sorted}
        headcountByDet={Object.fromEntries(headcountByDet)}
        tiers={tiers}
      />
    </div>
  )
}
