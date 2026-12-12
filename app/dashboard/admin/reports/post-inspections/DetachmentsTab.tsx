// app/dashboard/admin/reports/post-inspections/DetachmentsTab.tsx
//
// PR4: the ?tab=detachments view — extracted VERBATIM from the pre-PR4
// index page (PR1 settings list). Zero visual change from before; the only
// thing that moved is the surrounding chrome (heading + tab nav now live in
// page.tsx, which renders this alongside the compliance tab).

import Link from 'next/link'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import AddDetachmentCard from './AddDetachmentCard'
import type { ConfigIndexRow } from '@/lib/post-inspections/load-settings'
import type { DetachmentCardSummary } from '@/lib/post-inspections/load-compliance'
import type { ComplianceBand } from '@/lib/post-inspections/compliance'

// Same palette as the matrix BAND_CLASS (ComplianceMatrix.tsx) minus hovers —
// the chip is not interactive.
const CHIP_CLASS: Record<ComplianceBand, string> = {
  green: 'bg-emerald-100 text-emerald-900',
  amber: 'bg-amber-100 text-amber-900',
  red: 'bg-rose-100 text-rose-900',
  zero: 'bg-gray-800 text-white',
  na: '',
}

export default function DetachmentsTab({
  configs,
  canEdit,
  summaries,
}: {
  configs: ConfigIndexRow[]
  canEdit: boolean
  summaries: Record<string, DetachmentCardSummary>
}) {
  return (
    <div className="space-y-6">
      {canEdit && <AddDetachmentCard />}

      <div className="divide-y rounded-lg border bg-card">
        {configs.length === 0 && (
          <p className="p-6 text-sm text-muted-foreground">
            No detachments configured yet{canEdit ? ' — pick one above to start.' : '.'}
          </p>
        )}
        {configs.map((row) => (
          <Link
            key={row.config.id}
            href={`/dashboard/admin/reports/post-inspections/${row.detachment.id}`}
            className={cn('flex items-center justify-between gap-3 p-4 hover:bg-muted/50', TAP_MD)}
          >
            <div className="min-w-0">
              <p className="truncate font-medium">{row.detachment.name}</p>
              <p className="text-xs text-muted-foreground">
                {row.quadrant_count} quadrant{row.quadrant_count === 1 ? '' : 's'} ·{' '}
                {row.assignment_count} assignment{row.assignment_count === 1 ? '' : 's'} ·{' '}
                target {row.config.target_pct}%
              </p>
            </div>
            <div className="flex items-center gap-2">
              {(() => {
                const s = summaries[row.detachment.id]
                if (!s || s.band === 'na') return null
                return (
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums ${CHIP_CLASS[s.band]}`}
                    title="Compliance this period — filed vs required checks"
                  >
                    {s.overallPct === null ? '—' : `${s.overallPct}%`}
                  </span>
                )
              })()}
              {(summaries[row.detachment.id]?.openFindings ?? 0) > 0 && (
                <Badge variant="outline" className="border-rose-300 text-rose-700">
                  {summaries[row.detachment.id]!.openFindings} open finding{summaries[row.detachment.id]!.openFindings === 1 ? '' : 's'}
                </Badge>
              )}
              {!row.has_form && (
                <Badge variant="outline" className="border-amber-400 text-amber-700">No form</Badge>
              )}
              <Badge variant={row.config.enabled ? 'default' : 'secondary'}>
                {row.config.enabled ? 'Enabled' : 'Disabled'}
              </Badge>
              {row.detachment.status === 'terminated' && <Badge variant="destructive">Terminated</Badge>}
            </div>
          </Link>
        ))}
      </div>
    </div>
  )
}
