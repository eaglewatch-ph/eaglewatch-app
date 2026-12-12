'use client'
// The "By Security Assistant" card plus what belongs next to it when AI rates are on (3d-2): the note, the
// too-long / error lines, and (in table view, where ChartCard replaces its children with the generated table) the
// coaching links. The rates hook runs ONCE at the dashboard level and its state arrives here; this component is
// presentation only, so a TieredSection mounting/unmounting it never refetches.
import Link from 'next/link'
import { BySaTable } from '@/components/ci-stats/BySaTable'
import type { BySaRow } from '@/lib/ci-stats/types'
import type { SaRateRow } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import type { RatesState } from '@/components/uir-stats/useAiRates'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const coachingHref = (saId: string) => `/dashboard/reports/securityassistant/critical-incident/stats/sa/${saId}/coaching`

type Props = {
  rows: BySaRow[]
  rates: RatesState<SaRateRow>
  onPickSa: (saId: string) => void
  onViewAll?: (id: string) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}

export function BySaSection({ rows, rates, onPickSa, onViewAll, showTable, onToggleTable }: Props) {
  // Denied and "no data" are the same empty reply: show the columns only when there is something to show.
  const aiRates = rates.status === 'ready' && rates.byId.size > 0 ? rates.byId : null
  return (
    <div className="min-w-0 space-y-2">
      <BySaTable rows={rows} onPickSa={onPickSa} onViewAll={onViewAll} showTable={showTable} onToggleTable={onToggleTable}
        aiRates={aiRates} coachingHrefFor={aiRates ? coachingHref : undefined} />
      {/* OUTSIDE the card: in table view ChartCard replaces its children with the generated table, which would drop all of this. */}
      {aiRates && (
        <p data-testid="ci-ai-rates-note" className="text-xs text-gray-500">
          AI rates count Critical Incidents by incident date in the selected range and ignore the other filters on this page. Under 5 checked reports shows counts instead of percentages.
        </p>
      )}
      {rates.status === 'too_long' && <p className="text-xs text-gray-500">Range too long for AI rates (the limit is 400 days).</p>}
      {rates.status === 'error' && <p className="text-xs text-gray-500">AI rates couldn&apos;t be loaded.</p>}
      {showTable && aiRates && (
        <p data-testid="ci-ai-coaching-links" className="flex flex-wrap items-center gap-x-3 text-xs text-gray-600">
          <span>Coaching pages:</span>
          {rows.filter((r) => r.sa_id).map((r) => (
            <Link key={r.sa_id} href={coachingHref(r.sa_id as string)} className={cn('inline-flex items-center text-blue-700 underline', TAP_MD)}>{r.name ?? 'SA'}</Link>
          ))}
        </p>
      )}
    </div>
  )
}
