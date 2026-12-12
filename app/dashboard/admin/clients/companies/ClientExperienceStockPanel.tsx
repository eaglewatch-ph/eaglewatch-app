// app/dashboard/admin/clients/companies/ClientExperienceStockPanel.tsx
'use client'
//
// Per-CLIENT "Total experience" — the Experience page's row-1 headline tile
// scoped to one company, on the profile that opens from the Companies
// masterlist. The detachment profile has carried the same card since PR #939;
// this is the client-level twin of it, so an account manager can read a whole
// account's accumulated service without adding up its sites by hand.
//
// The scope is the only thing that differs. Both cards call the SAME RPC
// (get_experience_stock_series) with the SAME trailing-12-month as-of dates and
// reduce it through the SAME pure `stockPanelSummary`, so this figure is what
// the Experience page shows under `?client=<id>` — down to which months are
// blank. A bespoke per-client query would diverge the first time a guard's
// episode carries no detachment (the RPC attributes on
// `cov.detachment_id ?? emp.detachment_id`).
//
// Client component rather than the server component its detachment twin is:
// this "profile" is the masterlist's edit form, opened from client state, so
// there is no server render keyed on the client id to hang a Suspense slot off
// — see getClientExperienceStock's header. Same shape as ClientCadenceRollup,
// the read-only rollup that already sits in this form.
import { useEffect, useState } from 'react'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { MetricHint } from '@/components/ui/MetricHint'
import { Skeleton } from '@/components/ui/skeleton'
import { fmtYears } from '@/lib/experience/format'
import type { StockPanelSummary } from '@/lib/experience/stock-series'
import { InteractiveSparkline } from '@/app/dashboard/admin/human-resources/experience/InteractiveSparkline'
import {
  formatSignedYears, monthLabel,
} from '@/app/dashboard/admin/human-resources/experience/spark-format'
import { getClientExperienceStock } from './actions'
import { actionFailureText } from '@/lib/ui/failure-text'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'
/** The same neutral stroke the Experience page's four stock tiles use — the
 *  same measurement on the same axis must not arrive here in another colour. */
const STOCK_STROKE = 'hsl(var(--foreground))'

const HINT = [
  'The combined Eagle Watch service of every guard posted across this client’s sites, counted as of today — one number for how much experience the whole account is holding.',
  'Each month-end is a full reconstruction of who was posted at those sites then, not a running total: guards carry their years with them, so moving a guard between two of this client’s sites changes nothing here, while moving one to another client’s site moves the experience out.',
  'Outside employment is excluded. Prior-employer service has no as-of history to reconstruct from, so these months count Eagle Watch service only.',
]

type State =
  | { status: 'loading' }
  | { status: 'ready'; summary: StockPanelSummary | null }
  | { status: 'error'; error: string }

export default function ClientExperienceStockPanel({
  clientId, clientName, showHrLinks,
}: {
  clientId: string
  /** Named in the card's own subtitle so it stands on its own — it sits ABOVE
   *  the edit form, so "this client" would otherwise have no antecedent until
   *  the reader gets to the form's "Editing: …" line. */
  clientName: string
  /** The reconciliation strip and the CSV both live behind
   *  `requireAdminSection('human-resources')` on their own routes, so for a
   *  deployment-only viewer offering them would only produce an error line and
   *  a 302. Off for them — matching the sibling detachment panel. */
  showHrLinks: boolean
}) {
  const [state, setState] = useState<State>({ status: 'loading' })

  useEffect(() => {
    let alive = true
    // Re-armed on clientId: this panel is remounted-in-place as the admin opens
    // one client after another, and showing the previous account's line under
    // the new one's name is the failure worth guarding against.
    setState({ status: 'loading' })
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (alive ? getClientExperienceStock(clientId) : null)).then((r) => {
      if (!alive || !r) return
      if (r.ok) setState({ status: 'ready', summary: r.data })
      else setState({ status: 'error', error: r.error })
    }).catch((e) => {
      if (alive) setState({ status: 'error', error: actionFailureText(e, 'Could not load this client’s experience history.') })
    })
    return () => { alive = false }
  }, [clientId])

  const summary = state.status === 'ready' ? state.summary : null
  // "from Apr '26" when the account's roster doesn't reach back the full
  // window — a line whose left half is deliberately blank reads as a rendering
  // bug otherwise. Same caption convention as the Experience page's at-risk tile.
  const caption = summary?.partialFrom ? `12 mo · from ${monthLabel(summary.partialFrom)}` : '12 mo'

  return (
    // Sized by its grid column (1 of 3 beside the exit-timing chart), not
    // full-bleed: a 12-month line stretched across this wide masterlist
    // flattens the shape it exists to show — McDonalds moves ~10% over the
    // window and read as a straight line at 1100px.
    <section className="h-full space-y-2 rounded-xl border border-gray-200 bg-white p-4">
      <div>
        <h3 className="text-base font-semibold text-gray-900">
          Total experience
          <MetricHint label="Total experience" paragraphs={HINT} />
        </h3>
        <p className="text-xs text-gray-500">
          {/* No possessive: client names ending in "s" (McDonalds, Planet
              Sports) are most of this list. */}
          Combined years of service held across all sites for {clientName}, last 12 months.
        </p>
      </div>

      {state.status === 'loading' && (
        <div className="space-y-2">
          <Skeleton className="h-9 w-32 rounded" />
          <Skeleton className="h-4 w-40 rounded" />
          <Skeleton className="h-6 w-full rounded" />
        </div>
      )}

      {state.status === 'error' && <p className="text-sm text-gray-500">{state.error}</p>}

      {/* No known month at all = nobody with a recorded start date has been
          posted at any of this client's sites in the last 12 months. Distinct
          from "0.0 yrs", which would claim those guards have no service — see
          stockSparklines' null contract. */}
      {state.status === 'ready' && !summary && (
        <p className="text-sm text-gray-500">
          No guards with recorded service were posted at this client’s sites in the last 12 months.
        </p>
      )}

      {summary && (
        <>
          <div>
            <span className="text-3xl font-bold tabular-nums text-gray-900">
              {fmtYears(summary.totalYears)} yrs
            </span>
            <p className="text-xs text-gray-500">
              {summary.counted.toLocaleString('en-US')} guard
              {summary.counted === 1 ? '' : 's'} counted
              {summary.unknown > 0 && (
                // Guards with no start date on file sit outside the total rather
                // than counting as zero years — say so, or the headline reads as
                // covering everyone posted at the account.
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
              // The caption now rides inside the sparkline's own button,
              // sharing its row with the "Expand" affordance — rendering it
              // beside the chart would print it twice.
              caption={caption}
              note="Eagle Watch service only, for the guards posted at this client’s sites."
              exportHref={showHrLinks
                ? `${EXPERIENCE_PATH}/export?type=stock-series&client=${clientId}`
                : undefined}
              // The reconciliation strip ("how this month moved" — accrual +
              // joiners − leavers) is what makes an account's line readable: it
              // separates stock that grew just by people staying from stock a
              // transfer carried in from another client.
              reconcile={showHrLinks}
              // This page's `?client=` is the masterlist's own deep-link param
              // and is stripped whenever the form closes, so the scope must be
              // passed explicitly rather than left to the sparkline's
              // useSearchParams default — otherwise a card sitting under one
              // client's name could reconcile against company-wide totals.
              unitScope={{ client: clientId }}
            />
          </div>
        </>
      )}
    </section>
  )
}
