'use server'

import { requireAdmin } from '@/lib/auth'
import { getAllowanceReview, type ReviewRow } from '@/lib/allowance/review'
import {
  buildClientRollups,
  matchesReviewFilter,
  sortByAbsExcessDesc,
  type ReviewFilters,
} from '@/lib/allowance/review-filters'
import { POSITION_SHORT } from '@/lib/allowance/types'
import { escapeCsvCell } from '@/lib/csv'
import { assertSectionView } from '@/lib/admin-rbac/require'

export async function exportBySupervisorCsv(filters: ReviewFilters): Promise<string> {
  await requireAdmin()
  await assertSectionView('human-resources')
  const { rows } = await getAllowanceReview(filters.asOf)

  const filtered = rows.filter((r) =>
    matchesReviewFilter(
      { client_id: r.client_id, city: r.city, position: r.position, excess_lacking: r.excess_lacking },
      filters,
    ),
  )
  const sorted = sortByAbsExcessDesc(filtered)

  const header = [
    'Detachment',
    'Client',
    'City',
    'Area',
    'Supervisor',
    'Guard Code',
    'Position',
    'Start Date',
    'Shift',
    'Handled',
    'Standard',
    'Client $',
    'Agency $',
    'Total Actual',
    'Excess/Lacking',
    'Pool',
    'As Of',
  ].map(escapeCsvCell).join(',')

  const lines = sorted.map((r) =>
    [
      r.detachment_name,
      r.client_name,
      r.city,
      r.area,
      r.full_name,
      r.guard_code,
      POSITION_SHORT[r.position] ?? r.position,
      r.start_date,
      r.shift,
      r.handled,
      r.standard,
      r.client_subsidized,
      r.agency_subsidized,
      r.total_actual,
      r.excess_lacking,
      poolLabel(r.pool),
      filters.asOf,
    ].map(escapeCsvCell).join(','),
  )

  return [header, ...lines].join('\n')
}

/** The "Pool" CSV column (plan E2): how this row relates to a main/sub pool. Blank for plain rows. */
function poolLabel(pool: ReviewRow['pool']): string {
  if (!pool) return ''
  if (pool.kind === 'counted-on-main') return `Counted on ${pool.mainName}`
  if (pool.kind === 'main-pooled') return `Pooled with ${pool.subCount} sub-detachment${pool.subCount === 1 ? '' : 's'}`
  return `Sub of ${pool.mainName}`
}

export async function exportByClientCsv(filters: ReviewFilters): Promise<string> {
  await requireAdmin()
  await assertSectionView('human-resources')
  const { rows } = await getAllowanceReview(filters.asOf)

  const { visible } = buildClientRollups(rows, filters)

  const header = [
    'Client',
    '# Detachments',
    '# Supervisors',
    'Total Client',
    'Total Agency',
    'Total Actual',
    'Total Standard',
    'Total Excess/Lacking',
    'As Of',
  ].map(escapeCsvCell).join(',')

  const lines = visible.map((c) =>
    [
      c.client_name,
      c.detachment_count,
      c.supervisor_count,
      c.total_client,
      c.total_agency,
      c.total_actual,
      c.total_standard,
      c.total_excess,
      filters.asOf,
    ].map(escapeCsvCell).join(','),
  )

  return [header, ...lines].join('\n')
}
