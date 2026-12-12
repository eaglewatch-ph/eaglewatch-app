'use client'

import { useState } from 'react'
import Link from 'next/link'
import AllowanceMathDrawer from '@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/AllowanceMathDrawer'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'
import type { ReviewRow } from '@/lib/allowance/review'
import type { DetachmentHeadcount, TierRow } from '@/lib/allowance/types'
import { POSITION_SHORT } from '@/lib/allowance/types'
import { formatAllowance } from '@/lib/allowance/format'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

interface Props {
  rows: ReviewRow[]
  // Plain object so it serialises across the server→client boundary; we rebuild
  // the Map<string, DetachmentHeadcount> lookup client-side.
  headcountByDet: Record<string, DetachmentHeadcount>
  tiers: TierRow[]
}

export default function BySupervisorTable({ rows, headcountByDet, tiers }: Props) {
  const [openRow, setOpenRow] = useState<ReviewRow | null>(null)
  const drawerFocus = useDrawerFocus()
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')
  const handleOpenRow = (r: ReviewRow) => {
    drawerFocus.captureTrigger()
    setOpenRow(r)
  }

  if (rows.length === 0) {
    return (
      <div className="bg-white border border-gray-200 rounded-xl p-6 text-sm text-gray-500 text-center">
        No supervisor rows match the current filters.
      </div>
    )
  }

  const openHeadcount = openRow ? headcountByDet[openRow.detachment_id] : null

  return (
    <>
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="overflow-auto overscroll-contain max-h-[75dvh]">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase text-gray-500 sticky top-0 z-10 [&_th]:bg-gray-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
              <tr>
                <th className={`text-left px-3 ${padY} font-medium`}>Detachment</th>
                <th className={`text-left px-3 ${padY} font-medium`}>Client</th>
                <th className={`text-left px-3 ${padY} font-medium`}>City</th>
                <th className={`text-left px-3 ${padY} font-medium`}>Supervisor</th>
                <th className={`text-left px-3 ${padY} font-medium`}>Position</th>
                <th className={`text-left px-3 ${padY} font-medium`}>Shift</th>
                <th className={`text-right px-3 ${padY} font-medium`}>Handled</th>
                <th className={`text-right px-3 ${padY} font-medium`}>Standard</th>
                <th className={`text-right px-3 ${padY} font-medium`}>Client $</th>
                <th className={`text-right px-3 ${padY} font-medium`}>Agency $</th>
                <th className={`text-right px-3 ${padY} font-medium`}>Total</th>
                <th className={`text-right px-3 ${padY} font-medium`}>Excess/Lacking</th>
                <th className={`text-center px-2 ${padY} font-medium`} aria-label="Open math drawer" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => {
                const posShort = POSITION_SHORT[r.position] ?? r.position
                // Pool (plan E2): this person is judged once, on the main's row.
                const counted = r.pool?.kind === 'counted-on-main' ? r.pool : null
                const pooledMain = r.pool?.kind === 'main-pooled' ? r.pool : null
                const standardCell =
                  counted ? (
                    <Link
                      href={`/dashboard/admin/clients/detachments/${counted.mainId}?tab=supervisors`}
                      className={cn(TAP_MD, 'inline-flex items-center text-xs italic text-blue-700 hover:underline')}
                    >
                      Counted on {counted.mainName}
                    </Link>
                  )
                  : r.standard === null ? <span className="text-gray-400 italic">n/a</span>
                  : r.standard === 'Pro-Rated' ? <span className="text-amber-700 italic">Pro-Rated</span>
                  : formatAllowance(r.standard)
                const excessClass =
                  r.excess_lacking === null ? 'text-gray-400'
                  : r.excess_lacking < 0 ? 'text-red-600 font-semibold'
                  : r.excess_lacking > 0 ? 'text-green-600 font-semibold'
                  : 'text-gray-700'
                return (
                  <tr
                    key={`${r.detachment_id}-${r.employee_id}`}
                    className="hover:bg-gray-50 [content-visibility:auto] [contain-intrinsic-size:auto_44px]"
                  >
                    <td className={`px-3 ${padY}`}>
                      <Link
                        href={`/dashboard/admin/clients/detachments/${r.detachment_id}?tab=supervisors`}
                        className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded')}
                      >
                        {r.detachment_name}
                      </Link>
                    </td>
                    <td className={`px-3 ${padY} text-gray-700`}>{r.client_name ?? '—'}</td>
                    <td className={`px-3 ${padY} text-gray-500`}>{r.city ?? '—'}</td>
                    <td className={`px-3 ${padY}`}>
                      <Link
                        href={`/dashboard/admin/human-resources/employees/${r.employee_id}`}
                        className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded')}
                      >
                        {r.full_name}
                      </Link>
                      {r.guard_code && (
                        <span className="text-gray-400 ml-1" translate="no">·{r.guard_code}</span>
                      )}
                    </td>
                    <td className={`px-3 ${padY} text-gray-700`}>{posShort}</td>
                    <td className={`px-3 ${padY} text-gray-500`}>{r.shift ?? <span className="text-gray-300 italic">—</span>}</td>
                    <td className={`px-3 ${padY} text-right tabular-nums`}>
                      {r.handled === null ? <span className="text-gray-400 italic">n/a</span> : r.handled}
                    </td>
                    <td className={`px-3 ${padY} text-right tabular-nums`}>{standardCell}</td>
                    <td className={`px-3 ${padY} text-right tabular-nums`}>
                      {r.client_subsidized ? formatAllowance(r.client_subsidized) : <span className="text-gray-300">—</span>}
                    </td>
                    <td className={`px-3 ${padY} text-right tabular-nums`}>
                      {r.agency_subsidized ? formatAllowance(r.agency_subsidized) : <span className="text-gray-300">—</span>}
                    </td>
                    <td className={`px-3 ${padY} text-right tabular-nums`}>
                      {counted ? (
                        counted.own_total_actual !== null
                          ? <span className="text-gray-400" title={`Added to ${counted.mainName}'s Actual (pool)`}>{formatAllowance(String(counted.own_total_actual))}</span>
                          : <span className="text-gray-300">—</span>
                      ) : r.total_actual !== null ? formatAllowance(String(r.total_actual)) : <span className="text-gray-300">—</span>}
                      {pooledMain && pooledMain.included_total > 0 && (
                        <span className="block text-[10px] text-gray-500">incl. {formatAllowance(String(pooledMain.included_total))} from subs</span>
                      )}
                    </td>
                    <td className={`px-3 ${padY} text-right tabular-nums ${excessClass}`}>
                      {r.excess_lacking === null ? '—' : formatAllowance(String(r.excess_lacking))}
                    </td>
                    <td className={`px-2 ${padY} text-center`}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => handleOpenRow(r)}
                            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center w-9 h-9 rounded text-gray-400 hover:text-blue-600 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
                            aria-label={`Show allowance math for ${r.full_name}`}
                          >
                            <span aria-hidden className="text-base">ⓘ</span>
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="left">Show math</TooltipContent>
                      </Tooltip>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {openRow && openHeadcount && (
        <AllowanceMathDrawer
          row={openRow}
          headcount={openHeadcount}
          tiers={tiers}
          onClose={() => setOpenRow(null)}
          triggerRef={drawerFocus.triggerRef}
        />
      )}
    </>
  )
}
