// components/admin/profile/PeriodSummaryTable.tsx
//
// Per-pay-period rollup table for the Duty History tab. Each row tinted
// by `tint`. Period codes can deep-link to the DMC pivot for the same
// guard + period via `dmcHrefFor` — when the parent doesn't have a
// resolvable DMC URL (e.g. guard not assigned to a per-client roster)
// it should return null and the row renders the code as plain text.
//
// Days of Duty + Absent + Days-Off always add up to Days in Period — the
// Absent column is what makes that readable, so it stays visible even when
// it is 0 (as it is for every guard today: `dtr_entries` has no `absent`
// rows on prod yet, but the DMC edit modal and the DAR trigger both write
// the status). Muted at 0 so a real absence is what draws the eye.

import type { PeriodSummary } from '@/lib/duty-history/period-summary'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const TINT_CLASS: Record<PeriodSummary['tint'], string> = {
  excess:  'bg-gray-100',
  lacking: 'bg-red-50',
  normal:  '',
}

const TINT_LABEL: Record<PeriodSummary['tint'], string> = {
  excess:  'Excess Day-off',
  lacking: 'Lacking Day-off',
  normal:  '',
}

type Props = {
  periods: PeriodSummary[]
  /** Returns a DMC pivot deep-link for this guard+period, or null to render as plain text. */
  dmcHrefFor: (period: PeriodSummary) => string | null
}

export default function PeriodSummaryTable({ periods, dmcHrefFor }: Props) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs uppercase text-gray-500 bg-gray-50 border-b border-gray-200">
          <tr>
            <th className="text-left px-3 py-2">Period</th>
            <th className="text-left px-3 py-2">Detachment</th>
            <th className="text-right px-3 py-2">Days in Period</th>
            <th className="text-right px-3 py-2">Days of Duty</th>
            <th className="text-right px-3 py-2">Absent</th>
            <th className="text-right px-3 py-2">Days-Off</th>
            <th className="text-left px-3 py-2">Notes</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {periods.map((p) => {
            const href = dmcHrefFor(p)
            return (
              <tr key={p.periodCode} className={TINT_CLASS[p.tint]}>
                <td className="px-3 py-2 font-mono text-xs">
                  {href
                    ? <a href={href} className={cn('inline-flex items-center md:inline text-blue-600 hover:underline', TAP_MD)}>{p.periodCode}</a>
                    : <span className="text-gray-700">{p.periodCode}</span>}
                </td>
                <td className="px-3 py-2">{p.detachmentName ?? '—'}</td>
                <td className="px-3 py-2 text-right">{p.daysInPeriod}</td>
                <td className="px-3 py-2 text-right">{p.daysOfDuty}</td>
                <td className={`px-3 py-2 text-right ${p.daysAbsent > 0 ? 'font-medium text-red-700' : 'text-gray-400'}`}>
                  {p.daysAbsent}
                </td>
                <td className="px-3 py-2 text-right">{p.daysOff}</td>
                <td className="px-3 py-2">
                  {p.tint !== 'normal' && (
                    <span className={`text-xs px-1.5 py-0.5 rounded ${p.tint === 'excess' ? 'bg-gray-200 text-gray-800' : 'bg-red-100 text-red-800'}`}>
                      {TINT_LABEL[p.tint]}
                    </span>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
