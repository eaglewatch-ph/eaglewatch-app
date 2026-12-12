'use client'

// Clinic capacity planner — "if we can see N guards a week, when does the
// APE/Chest PA backlog clear?". Collapsed by default; the capacity number
// persists per-browser. All inputs are already on the page (the same medical
// world-state the calendar and digest read), so opening this costs no query.
//
// ONE unit throughout (plan R7-3 / R9-9): a guard clinic episode over APE + Chest PA, one visit per
// guard. The backlog is distinct guards with an overdue APE or Chest PA, the cohorts are distinct guards
// per month of their earliest due date, and the MEASURED rate (§3e item 12) is observed clearances — a
// guard going from >= 1 of the two overdue to neither — reconstructed from the renewal events, with
// inflow from expiry dates crossing days, decomposed rather than netted (see lib/doc201/clinic-planner.ts
// and measured-flow.ts for why the history table's Change row is the wrong input).
//
// The panel ALWAYS states which rate it ran on. A projection whose input is
// invisible is a number the reader has to trust rather than check, and the two
// answers can differ by months.
import { useEffect, useState } from 'react'
import { planClinicCapacity, type MonthlyCohort } from '@/lib/doc201/capacity-plan'
import { CLINIC_PLANNER_SCOPE } from '@/lib/doc201/clinic-planner'
import {
  describeRateSource, type CapacityRateSource, type MeasuredFlow,
} from '@/lib/doc201/measured-flow'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import SectionCard from './SectionCard'

const STORAGE_KEY = 'eaglewatch.doc201.clinicCapacity.v1'
const DEFAULT_CAPACITY = 100

export default function CapacityPlannerPanel({
  backlog,
  monthlyCohorts,
  startDate,
  flow = null,
}: {
  /** Distinct active guards with an overdue APE or Chest PA (doc201_clinic_episodes). */
  backlog: number
  /** Distinct guards per month of their earliest APE / Chest PA due date. */
  monthlyCohorts: MonthlyCohort[]
  startDate: string
  /** Measured clinic flow over the trailing window, or null when the ledger
   *  read failed. Null degrades the panel to exactly its pre-§3e behaviour. */
  flow?: MeasuredFlow | null
}) {
  // Seeded with the default so server and first client render agree; the
  // stored value is applied post-hydration in the effect below.
  const [capacity, setCapacity] = useState(DEFAULT_CAPACITY)
  // Default to the measured rate WHEN THERE IS ONE — the whole point of the
  // item is that the assumption was the weakest part of the projection.
  const canMeasure = flow?.clearancePerWeek != null && flow.clearancePerWeek > 0
  const [source, setSource] = useState<CapacityRateSource>('assumed')

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY)
      const n = stored == null ? NaN : Number(stored)
      if (Number.isFinite(n) && n > 0) setCapacity(Math.floor(n))
    } catch {
      // localStorage may be unavailable (private mode) — the default is fine.
    }
    // Applied post-hydration for the same reason the stored capacity is: the
    // server render has no way to know and a mismatch is a hydration error.
    if (canMeasure) setSource('measured')
  }, [canMeasure])

  function update(next: number) {
    setCapacity(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, String(next))
    } catch {
      // ignore
    }
  }

  // The rate the simulation actually runs on. Rounded to a whole number of
  // guards: the simulation consumes integer capacity per week, and carrying a
  // decimal into it would imply a precision the ledger cannot support.
  const effectiveCapacity = source === 'measured' && canMeasure
    ? Math.max(1, Math.round(flow!.clearancePerWeek!))
    : capacity
  const plan = planClinicCapacity(backlog, monthlyCohorts, effectiveCapacity, startDate)
  // Show the first 12 weeks; the horizon is 26 but a quarter is the planning
  // window anyone actually acts on.
  const shown = plan.weeks.slice(0, 12)

  return (
    // Collapsed by default; the body is not mounted while closed (SectionCard), exactly as before.
    <SectionCard title="Clinic capacity planner" description={<p>{plan.summary}</p>} collapsible bodyId="clinic-capacity-body">
      <div>
          {canMeasure && (
            <div className="mb-3 flex w-fit items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground">
              <button
                type="button"
                onClick={() => setSource('measured')}
                aria-pressed={source === 'measured'}
                title="Project at the rate the document ledger actually recorded"
                className={cn(
                  TAP_MD,
                  'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
                  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  source === 'measured' ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
                )}
              >
                Measured rate
              </button>
              <button
                type="button"
                onClick={() => setSource('assumed')}
                aria-pressed={source === 'assumed'}
                title="Project at a rate you set"
                className={cn(
                  TAP_MD,
                  'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
                  'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  source === 'assumed' ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
                )}
              >
                My assumption
              </button>
            </div>
          )}

          <label className="flex items-center gap-2 text-xs font-medium text-foreground">
            Clinic capacity per week
            <input
              type="number"
              min={0}
              step={5}
              value={source === 'measured' && canMeasure ? effectiveCapacity : capacity}
              disabled={source === 'measured' && canMeasure}
              onChange={(e) => update(Math.max(0, Number(e.target.value) || 0))}
              className={cn(TAP_MD, 'w-24 rounded-md border border-input bg-background px-2 py-1 text-base md:text-sm tabular-nums disabled:bg-muted disabled:text-muted-foreground')}
            />
            <span className="font-normal text-muted-foreground">guards</span>
          </label>

          {/* ALWAYS rendered, in both modes. Naming the input is the whole
              point of item 12 — the two rates can differ by months, and a
              projection that does not say which one it ran is a number the
              reader has to take on faith. */}
          <p className="mt-2 text-xs text-muted-foreground">
            {describeRateSource(source, flow, capacity)}
          </p>
          {source === 'measured' && canMeasure && (
            <>
              <p className="mt-1 text-xs text-muted-foreground">
                An observed clearance is a guard who, after that day&apos;s recorded renewals, has neither
                APE nor Chest PA overdue any more (renewing one of the two while the other is still
                overdue is not one; both on the same day is one). Event dates are administrative: a
                batch import lands on its import day, so a single week can read busier or quieter than
                the clinic actually was.
              </p>
              {flow!.inflowPerWeek != null && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Newly overdue guards come from the expiry dates passing, not from import events, and are
                  counted SEPARATELY from clearances — the simulation below models clearance itself, so
                  feeding it a net figure would count the same renewals twice. Over the observed window the
                  two net out to{' '}
                  <span className="tabular-nums">
                    {flow!.net > 0 ? `+${flow!.net}` : flow!.net}
                  </span>{' '}
                  guards.
                </p>
              )}
              <ClearanceTrend weekly={flow!.weekly ?? []} />
            </>
          )}

          <p className="mt-2 text-xs text-muted-foreground">
            Scope: {CLINIC_PLANNER_SCOPE}. {backlog} guards overdue now (APE or Chest PA) · cohort-first
            each week (guards whose first document falls due that month are never displaced by backlog
            work).
          </p>

          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full text-xs tabular-nums">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="py-1 pr-3 font-medium">Week of</th>
                  <th className="py-1 pr-3 font-medium">Due-cohort</th>
                  <th className="py-1 pr-3 font-medium">Backlog</th>
                  <th className="py-1 font-medium">Backlog left</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((w) => (
                  <tr key={w.weekStart} className="border-b">
                    <td className="py-1 pr-3 text-foreground">{w.weekStart}</td>
                    <td className="py-1 pr-3 text-foreground">{w.onCohort}</td>
                    <td className="py-1 pr-3 text-foreground">{w.onBacklog}</td>
                    <td className={`py-1 ${w.backlogRemaining === 0 ? 'text-success-fg' : 'text-foreground'}`}>
                      {w.backlogRemaining}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
      </div>
    </SectionCard>
  )
}

/** Weekly observed clearances as a sparkline. The inline SVG is decorative (aria-hidden inside TrendSparkline), so the
 *  wrapper carries the accessible name and a visible text summary says the same thing in words. Stroke is currentColor,
 *  so the colour classes below carry it through light and dark. Hidden under 3 weeks of data (TrendSparkline's rule). */
function ClearanceTrend({ weekly }: { weekly: Array<{ weekStart: string; clearances: number }> }) {
  if (weekly.length < 3) return null
  const counts = weekly.map((w) => w.clearances)
  const low = Math.min(...counts)
  const high = Math.max(...counts)
  const latest = counts[counts.length - 1]
  const summary =
    `Observed clearances per week over the last ${weekly.length} weeks, oldest to newest: ` +
    `low ${low}, high ${high}, latest ${latest} guards`
  return (
    <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
      <span role="img" aria-label={summary} data-testid="clearance-trend" className="shrink-0">
        <TrendSparkline points={counts} width={120} height={28} color="text-info-fg" />
      </span>
      <span className="tabular-nums">
        Weekly observed clearances, last {weekly.length} weeks: low {low}, high {high}, latest {latest}
      </span>
    </div>
  )
}
