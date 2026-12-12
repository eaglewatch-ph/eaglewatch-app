// app/dashboard/admin/clients/detachments/[id]/DetachmentExperienceStockPanel.tsx
// Per-detachment "Total experience" — the Experience page's row-1 headline
// tile scoped to this site, sitting beside the exit-timing chart on the
// profile's Deployment tab.
//
// The pairing is the point. Exit timing answers "are guards leaving this site
// earlier than they used to"; this answers "is the site's accumulated service
// growing or draining". A site can post a healthy median tenure at exit while
// its stock quietly falls (few exits, but no experienced arrivals either), and
// neither panel shows that on its own.
//
// Parity contract, same as the sibling panel: this must read EXACTLY what the
// Experience page's Total experience tile reads under `?detachment=<id>`. It
// gets there by calling the SAME RPC with the SAME unit-filter argument
// (`p_detachment_id`) and the same trailing-12-month as-of dates, then mapping
// it through the same `stockSparklines` helper — no bespoke per-site query,
// which would diverge on the RPC's `cov.detachment_id ?? emp.detachment_id`
// attribution rule the moment a guard's episode carries no detachment.
//
// One call, not two: the newest point of the series IS today's reading
// (monthEndDate pins the in-progress month to today — see the migration's
// parity note), so the headline figure comes out of the plotted points rather
// than a second whole-roster query that could round differently.
import { Suspense } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { MetricHint } from '@/components/ui/MetricHint'
import { createAdminClient } from '@/lib/supabase/admin'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { trailing12Months } from '@/lib/experience/flow'
import { monthEndDate } from '@/lib/experience/snapshot'
import { fmtYears } from '@/lib/experience/format'
import { stockPanelSummary, type StockSeriesRow } from '@/lib/experience/stock-series'
import { InteractiveSparkline } from '@/app/dashboard/admin/human-resources/experience/InteractiveSparkline'
import { formatSignedYears, monthLabel } from '@/app/dashboard/admin/human-resources/experience/spark-format'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'
/** Same neutral stroke the Experience page's four stock tiles use — this is
 *  the same measurement on the same axis, so it must not arrive here in a
 *  different colour. */
const STOCK_STROKE = 'hsl(var(--foreground))'

const HINT = [
  'The combined Eagle Watch service of every guard posted here, counted as of today — one number for how much experience this site is actually holding.',
  'Each month-end is a full reconstruction of who was posted here then, not a running total: guards carry their years with them when they transfer in or out, so a transfer moves experience between sites rather than creating or destroying it.',
  'Outside employment is excluded. Prior-employer service has no as-of history to reconstruct from, so these months count Eagle Watch service only.',
]

async function PanelBody({ detachmentId, showHrLinks }: { detachmentId: string; showHrLinks: boolean }) {
  const admin = createAdminClient()
  const today = getRequestTodayPHT()
  const months = trailing12Months(today)
  const { data, error } = await (admin as any).rpc('get_experience_stock_series', {
    p_months: months.map(m => monthEndDate(m, today)),
    p_detachment_id: detachmentId,
    p_client_id: null,
  })

  if (error) {
    // Degrade to a note rather than failing the tab — same posture as the
    // Experience page, which drops the sparklines and keeps the page.
    console.error('[detachment experience-stock] stock-series RPC failed', error)
    return (
      <p className="text-sm text-gray-500">
        Couldn’t load this site’s experience history just now.
      </p>
    )
  }

  // Same reduction the client profile's twin card uses, so the two can only
  // ever differ by scope — see stockPanelSummary.
  const summary = stockPanelSummary((data ?? []) as StockSeriesRow[], months)

  // No known month at all = nobody with a recorded start date has been posted
  // here in the last 12 months. Distinct from "0.0 yrs", which would claim the
  // guards here have no service — see stockSparklines' null contract.
  if (!summary) {
    return (
      <p className="text-sm text-gray-500">
        No guards with recorded service were posted here in the last 12 months.
      </p>
    )
  }

  // "from Apr '26" when the site's roster doesn't reach back the full window —
  // a line whose left half is deliberately blank reads as a rendering bug
  // otherwise. Same caption convention as the Experience page's at-risk tile.
  const caption = summary.partialFrom ? `12 mo · from ${monthLabel(summary.partialFrom)}` : '12 mo'
  const exportHref = showHrLinks
    ? `${EXPERIENCE_PATH}/export?type=stock-series&detachment=${detachmentId}`
    : undefined

  return (
    <>
      <div>
        <span className="text-3xl font-bold tabular-nums text-gray-900">{fmtYears(summary.totalYears)} yrs</span>
        <p className="text-xs text-gray-500">
          {summary.counted.toLocaleString('en-US')} guard
          {summary.counted === 1 ? '' : 's'} counted
          {summary.unknown > 0 && (
            // Guards with no start date on file sit outside the total rather
            // than counting as zero years — say so, or the headline reads as
            // covering everyone posted here.
            <> · {summary.unknown.toLocaleString('en-US')} with no start date on file</>
          )}
        </p>
      </div>
      {summary.change != null && summary.changeFrom && (
        <p className="text-xs text-gray-600">
          <span className={summary.change >= 0 ? 'font-medium text-emerald-600' : 'font-medium text-red-600'}>
            {formatSignedYears(summary.change)}
          </span>{' '}
          since {monthLabel(summary.changeFrom)}
        </p>
      )}
      <div>
        <InteractiveSparkline
          points={summary.points}
          stroke={STOCK_STROKE}
          kind="years"
          label="Total experience"
          // The caption now rides inside the sparkline's own button, sharing
          // its row with the "Expand" affordance — rendering it beside the
          // chart would print it twice.
          caption={caption}
          note="Eagle Watch service only, for the guards posted at this site."
          exportHref={exportHref}
          // The reconciliation strip ("how this month moved" — accrual +
          // joiners − leavers) is the whole reason a site's line is readable:
          // it separates stock that grew just by people staying from stock a
          // transfer carried in. Its fetch is HR-gated (net-change-totals
          // calls requireAdminSection itself), so a deployment-only viewer
          // would only get its error line — off for them.
          reconcile={showHrLinks}
          // This page's URL carries no ?detachment=, so the fetch must be told
          // the scope explicitly or it would answer company-wide.
          unitScope={{ detachment: detachmentId }}
        />
      </div>
    </>
  )
}

export default function DetachmentExperienceStockPanel({
  detachmentId,
  showHrLinks,
}: {
  detachmentId: string
  showHrLinks: boolean
}) {
  return (
    <section id="experience-stock" className="space-y-2 rounded-xl border border-gray-200 bg-white p-4">
      <div>
        <h2 className="text-base font-semibold text-gray-900">
          Total experience
          <MetricHint label="Total experience" paragraphs={HINT} />
        </h2>
        <p className="text-xs text-gray-500">
          Combined years of service held at this site, last 12 months.
        </p>
      </div>
      <Suspense
        fallback={
          <div className="space-y-2">
            <Skeleton className="h-9 w-32 rounded" />
            <Skeleton className="h-4 w-40 rounded" />
            <Skeleton className="h-6 w-full rounded" />
          </div>
        }
      >
        <PanelBody detachmentId={detachmentId} showHrLinks={showHrLinks} />
      </Suspense>
    </section>
  )
}
