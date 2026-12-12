import Link from 'next/link'
import { getAllowanceReview } from '@/lib/allowance/review'
import { buildClientRollups, type ReviewFilters } from '@/lib/allowance/review-filters'
import { formatAllowance } from '@/lib/allowance/format'
import FiltersBar from './FiltersBar'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export default async function ByClientTab({ filters }: { filters: ReviewFilters }) {
  const { rows, clients, cities } = await getAllowanceReview(filters.asOf)

  // Pre-filter -> roll up -> non-zero toggle on the TOTALS, pool-aware (shared with the CSV export; E-R4).
  const { rolled, visible } = buildClientRollups(rows, filters)

  // Company-wide totals (footer) computed from the visible rollup.
  const totals = visible.reduce(
    (acc, c) => ({
      detachment_count: acc.detachment_count + c.detachment_count,
      supervisor_count: acc.supervisor_count + c.supervisor_count,
      total_client: acc.total_client + c.total_client,
      total_agency: acc.total_agency + c.total_agency,
      total_actual: acc.total_actual + c.total_actual,
      total_standard: acc.total_standard + c.total_standard,
      total_excess: acc.total_excess + c.total_excess,
    }),
    {
      detachment_count: 0, supervisor_count: 0,
      total_client: 0, total_agency: 0, total_actual: 0, total_standard: 0, total_excess: 0,
    },
  )

  return (
    <div className="space-y-4">
      <FiltersBar filters={filters} clients={clients} cities={cities} />
      <div className="text-xs text-gray-500">
        Showing <span className="font-semibold text-gray-900">{visible.length}</span> of {rolled.length} client roll-ups
        {filters.nonzeroOnly && ' with non-zero Total Excess/Lacking'}.
      </div>

      {visible.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-xl p-6 text-sm text-gray-500 text-center">
          No client roll-ups match the current filters.
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
          <div className="overflow-auto overscroll-contain max-h-[75dvh]">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-xs uppercase text-gray-500 sticky top-0 z-10 [&_th]:bg-gray-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Client</th>
                  <th className="text-right px-3 py-2 font-medium"># Det.</th>
                  <th className="text-right px-3 py-2 font-medium" title="Supervisors: each person counted once per detachment, or once across a main detachment and its subs"># Sup.</th>
                  <th className="text-right px-3 py-2 font-medium">Total Client $</th>
                  <th className="text-right px-3 py-2 font-medium">Total Agency $</th>
                  <th className="text-right px-3 py-2 font-medium">Total Actual</th>
                  <th className="text-right px-3 py-2 font-medium">Total Standard</th>
                  <th className="text-right px-3 py-2 font-medium">Total Excess/Lacking</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {visible.map((c) => {
                  const excessClass =
                    c.total_excess < 0 ? 'text-red-600 font-semibold'
                    : c.total_excess > 0 ? 'text-green-600 font-semibold'
                    : 'text-gray-700'
                  const drilldownHref = c.client_id
                    ? `/dashboard/admin/human-resources/supervisors?view=allowance&client=${encodeURIComponent(c.client_id)}&nonzero=0`
                    : null
                  return (
                    <tr key={c.client_id ?? '__unassigned__'} className="hover:bg-gray-50">
                      <td className="px-3 py-2">
                        {drilldownHref ? (
                          <Link href={drilldownHref} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>
                            {c.client_name}
                          </Link>
                        ) : (
                          <span className="text-gray-500 italic">{c.client_name}</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{c.detachment_count}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{c.supervisor_count}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatAllowance(String(c.total_client))}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{formatAllowance(String(c.total_agency))}</td>
                      <td className="px-3 py-2 text-right tabular-nums font-semibold">{formatAllowance(String(c.total_actual))}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-500">{formatAllowance(String(c.total_standard))}</td>
                      <td className={`px-3 py-2 text-right tabular-nums ${excessClass}`}>
                        {formatAllowance(String(c.total_excess))}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot className="bg-slate-50 border-t-2 border-slate-300 text-sm font-semibold">
                <tr>
                  <td className="px-3 py-2 uppercase text-[10px] tracking-wide text-slate-600">Company-wide total</td>
                  <td className="px-3 py-2 text-right tabular-nums">{totals.detachment_count}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{totals.supervisor_count}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatAllowance(String(totals.total_client))}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatAllowance(String(totals.total_agency))}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatAllowance(String(totals.total_actual))}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-500">{formatAllowance(String(totals.total_standard))}</td>
                  <td className={`px-3 py-2 text-right tabular-nums ${
                    totals.total_excess < 0 ? 'text-red-700'
                    : totals.total_excess > 0 ? 'text-green-700'
                    : 'text-slate-700'
                  }`}>
                    {formatAllowance(String(totals.total_excess))}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
