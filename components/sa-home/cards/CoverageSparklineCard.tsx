// components/sa-home/cards/CoverageSparklineCard.tsx
//
// 7-day aggregate coverage trend for the SA's scoped detachments.
// Respects ctx.sa.clientFilter: when a specific client is selected, the
// sparkline narrows to that client's detachments (ctx.sa.stores plus ctx.sa.detachmentClients, so a Planet
// Sports detachment with no store row still counts).
// Reuses the existing TrendSparkline SVG component (no chart library).
import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import {
  getSaCoverageSparkline,
  buildSparklinePoints,
} from '@/lib/dashboard/role-home/fetchers/sa/coverage-sparkline'
import { detachmentIdsForClientFilter } from '@/lib/dashboard/role-home/fetchers/sa/scope'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function CoverageSparklineCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const clientFilter = ctx.sa?.clientFilter ?? 'all'

  // Narrow detachment scope to the selected client when a specific filter is active.
  const scopedDetIds = detachmentIdsForClientFilter({
    clientFilter,
    detachmentIds: ctx.detachmentIds,
    stores: ctx.sa?.stores ?? [],
    detachmentClients: ctx.sa?.detachmentClients ?? {},
  })

  const { days, latestPct, readFailed } = await getSaCoverageSparkline(supabase, scopedDetIds)

  // A failed read is unknown, never "0%": same shell as InspectionsFiledCard's failed branch (hero "—", amber text).
  if (readFailed) {
    return (
      <CardShell
        cardKey="sa-coverage-sparkline"
        title="Coverage trend"
        subtitle="7-day avg coverage (on-duty vs IDOF)"
        heroNum="—"
        severity="warn"
        spanCols={2}
      >
        <p className="text-sm text-amber-700 py-1">
          Couldn&apos;t load coverage — this is not a zero.
        </p>
      </CardShell>
    )
  }

  const points = buildSparklinePoints(days)

  // Latest % label shown in the hero area
  const latestLabel = `${Math.round(latestPct)}%`
  const severity = latestPct >= 90 ? 'ok' : latestPct >= 60 ? 'warn' : 'danger'

  const hasData = days.some((d) => d.pct > 0)

  return (
    <CardShell
      cardKey="sa-coverage-sparkline"
      title="Coverage trend"
      subtitle="7-day avg coverage (on-duty vs IDOF)"
      heroNum={latestLabel}
      severity={severity}
      spanCols={2}
    >
      {hasData ? (
        <div className="flex items-center gap-3 mt-1">
          {/* Accessible label for screen readers: TrendSparkline itself is aria-hidden */}
          <span className="sr-only">
            7-day coverage trend: {days.map((d) => `${d.date}: ${Math.round(d.pct)}%`).join(', ')}
          </span>
          <TrendSparkline
            points={points}
            width={120}
            height={24}
            color={severity === 'danger' ? 'text-red-500' : severity === 'warn' ? 'text-amber-500' : 'text-green-500'}
          />
          <span className="text-xs text-gray-400" aria-hidden="true">
            {days[0]?.date?.slice(5)} → today
          </span>
        </div>
      ) : (
        <p className="text-sm text-gray-400 py-1">No soundoff data for the last 7 days.</p>
      )}
    </CardShell>
  )
}
