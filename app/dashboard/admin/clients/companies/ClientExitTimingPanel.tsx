// app/dashboard/admin/clients/companies/ClientExitTimingPanel.tsx
'use client'
//
// Per-CLIENT exit timing — the Experience page's "Exit timing" chart scoped to
// one company, beside its Total-experience card. The detachment profile has
// carried this pair since #806/#939; this is the account-level twin.
//
// The pairing is the point, at either scale: exit timing answers "are guards
// leaving this account earlier than they used to", the stock card answers "is
// the service it holds growing or draining". An account can post a healthy
// median tenure at exit while its stock quietly falls — few exits is not the
// same as experienced arrivals — and neither panel shows that alone.
//
// Client component + server action for the same reason its sibling is: a
// client "profile" here is the masterlist's edit form, opened from client
// state, so there is no server render keyed on the client id (see
// getClientExitTiming's header).
import { useEffect, useState } from 'react'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import Link from 'next/link'
import { ExternalLink, Download } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { fmtYears } from '@/lib/experience/format'
import { HIGH_CHURN_MIN_EARLY_AWOL, AWOL_EXIT_REASON } from '@/lib/experience/awol90'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { ExperienceExitTimingChart } from '@/app/dashboard/admin/human-resources/experience/ExperienceExitTimingChart'
import { getClientExitTiming, type ClientExitTiming } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'

type State =
  | { status: 'loading' }
  | { status: 'ready'; data: ClientExitTiming }
  | { status: 'error'; error: string }

export default function ClientExitTimingPanel({
  clientId, showHrLinks,
}: {
  clientId: string
  /** Every drill here lands on an HR-gated route (the Experience page and its
   *  export route both call `requireAdminSection('human-resources')`), so for
   *  a deployment-only viewer they render as plain text instead of links that
   *  would only 302. Same posture as the detachment twin. */
  showHrLinks: boolean
}) {
  const [state, setState] = useState<State>({ status: 'loading' })

  useEffect(() => {
    let alive = true
    setState({ status: 'loading' })
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (alive ? getClientExitTiming(clientId) : null)).then((r) => {
      if (!alive || !r) return
      if (r.ok) setState({ status: 'ready', data: r.data })
      else setState({ status: 'error', error: r.error })
    }).catch((e) => {
      if (alive) setState({ status: 'error', error: actionFailureText(e, 'Could not load this client’s exit timing.') })
    })
    return () => { alive = false }
  }, [clientId])

  const d = state.status === 'ready' ? state.data : null
  const clientQs = `client=${clientId}`
  const lostTableHref = d
    ? `${EXPERIENCE_PATH}?${clientQs}&from=${d.windowStart}&to=${d.today}`
    : ''
  // Scoped to the WORST SITE, not the client: the number this link wraps is
  // that one site's early-AWOL count, and a client-scoped drill would open a
  // longer list than the figure the reader just clicked.
  const earlyAwolHref = d?.highChurn
    ? `${EXPERIENCE_PATH}?detachment=${d.highChurn.topId}&reason=${AWOL_EXIT_REASON}`
      + `&tenure=lt90&from=${d.windowStart}&to=${d.today}`
    : ''

  return (
    <section className="space-y-2 rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-gray-900">Exit timing</h3>
          <p className="text-xs text-gray-500">
            Median tenure at exit per month, last 12 months — lower = guards leaving this client’s
            sites earlier.
          </p>
        </div>
        {/* Both targets self-gate on human-resources, so for a
            deployment-only viewer these buttons would 302 — hidden instead. */}
        {showHrLinks && (
          <div className="flex shrink-0 items-center gap-2">
            <a
              href={`${EXPERIENCE_PATH}/export?type=exit-timing&client=${clientId}`}
              download
              className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50')}
            >
              <Download className="size-3.5" aria-hidden />
              CSV
            </a>
            <Link
              href={`${EXPERIENCE_PATH}?${clientQs}`}
              className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50')}
            >
              <ExternalLink className="size-3.5" aria-hidden />
              Open in Experience
            </Link>
          </div>
        )}
      </div>

      {state.status === 'loading' && (
        <div className="space-y-2">
          <Skeleton className="h-5 w-64 rounded" />
          <Skeleton className="h-[200px] w-full rounded-lg" />
        </div>
      )}

      {state.status === 'error' && <p className="text-sm text-gray-500">{state.error}</p>}

      {d && (
        <>
          <p className="text-sm text-gray-700">
            {showHrLinks ? (
              <Link href={lostTableHref} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-blue-700 hover:underline')}>
                {d.exits.toLocaleString()} exit{d.exits === 1 ? '' : 's'} in the last 12 months
              </Link>
            ) : (
              <span className="font-medium">
                {d.exits.toLocaleString()} exit{d.exits === 1 ? '' : 's'} in the last 12 months
              </span>
            )}
            {d.medianYears != null && (
              <> · median tenure at exit <span className="font-medium">{fmtYears(d.medianYears)} yrs</span></>
            )}
          </p>
          <ExperienceExitTimingChart rows={d.rows} height={200} backfillLink={showHrLinks} />
          {d.placeholderCount > 0 && (
            // No backfill CTA, deliberately: the worklist's undated_exit action
            // writes START dates only and never touches end_date/source — the
            // pair this exclusion keys on — so no action anywhere can bring
            // these exits into a month bucket. Same wording as the detachment
            // twin, which removed its CTA for exactly this reason.
            <p className="text-[11px] leading-snug text-gray-500">
              {d.placeholderCount.toLocaleString()} earlier exit
              {d.placeholderCount === 1 ? ' was' : 's were'} bulk-closed with a placeholder date —
              the real exit date{d.placeholderCount === 1 ? ' is' : 's are'} unknown (only the
              physical 201 file has {d.placeholderCount === 1 ? 'it' : 'them'}), so{' '}
              {d.placeholderCount === 1 ? 'it' : 'they'} can never appear in this monthly chart.
            </p>
          )}
          {d.highChurn && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
              <div className="flex items-start justify-between gap-3">
                <p className="text-xs leading-snug text-amber-800">
                  <span className="font-semibold text-amber-900">High early-AWOL churn.</span>{' '}
                  {/* Counted in SITES, not in this client's total early AWOLs:
                      the >=3 threshold is what puts a SITE on the retention
                      worklist, and applied to a 224-site account it would fire
                      for almost everyone while meaning nothing. */}
                  {d.highChurn.sites} of this client’s site{d.highChurn.sites === 1 ? '' : 's'}{' '}
                  {d.highChurn.sites === 1 ? 'is' : 'are'} at or past the ≥
                  {HIGH_CHURN_MIN_EARLY_AWOL} threshold for guards going permanent-AWOL within
                  their first {EARLY_EXIT_DAYS} days — worst is{' '}
                  <span className="font-medium">{d.highChurn.topName}</span> with{' '}
                  {showHrLinks ? (
                    <Link href={earlyAwolHref} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium underline hover:text-amber-700')}>
                      {d.highChurn.topEarly}
                    </Link>
                  ) : (
                    <span className="font-medium">{d.highChurn.topEarly}</span>
                  )}
                  .
                </p>
                {showHrLinks && (
                  <Link
                    href={`${EXPERIENCE_PATH}/retention-worklist`}
                    className={cn(TAP_MD, 'inline-flex items-center shrink-0 text-xs font-medium text-amber-900 underline hover:text-amber-700')}
                  >
                    Open worklist →
                  </Link>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  )
}
