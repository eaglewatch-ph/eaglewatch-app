'use client'
// Adoption funnel panel (backlog #18) — program health for guard self-service,
// collapsed by default so the queue stays the page's primary job.
import { useState } from 'react'
import { formatDatePHT } from '@/lib/datetime/pht'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { FunnelPanelData } from './funnel-queries'
import { visitsUnderstated, VISITS_RECORDED_FROM } from '@/lib/doc201/funnel'
import type { CycleFunnel, StageSplit, FunnelCoverage } from '@/lib/doc201/funnel'
import { MetricHint } from '@/components/ui/MetricHint'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const STAGES: Array<{ key: keyof Pick<CycleFunnel, 'nudged' | 'read' | 'visited' | 'submitted' | 'approved'>; label: string }> = [
  { key: 'nudged', label: 'Nudged' },
  { key: 'read', label: 'Read the nudge' },
  { key: 'visited', label: 'Visited My Documents' },
  { key: 'submitted', label: 'Submitted a renewal' },
  { key: 'approved', label: 'Renewal approved' },
]

// Plain-words help for the numbers on this panel (shown in the ⓘ popovers beside them).
const CYCLE_HELP = [
  'A cycle is a fixed 14-day window. Cycle 1 started on the day the first renewal reminder was ever sent; each next cycle starts when the previous one ends, and the latest runs to today.',
  'Nobody picks the dates: the app sets them.',
]
const LAG_HELP = [
  'After a guard gets their first reminder in the cycle, how long it takes them to upload a renewal.',
  'For example "median 6d · p90 11d" means half of the guards who uploaded did so within 6 days, and 9 in 10 within 11 days.',
]
const COVERAGE_HELP = [
  'Guards who have a document (other than the LESP licence) that is expired or runs out within the next 30 days, and that has no renewal waiting for review. These numbers show whether they can be reached by a reminder at all: they have an app account, have none, never signed in, signed in within the last 14 days, or are dormant (more than 14 days).',
]
const COVERAGE_ITEM_HELP: Record<string, string> = {
  'Needing renewal': 'Guards who have a document (other than the LESP licence) that is expired or runs out within 30 days, with no renewal already waiting for review.',
  'Reachable (has an account)': 'Of those, guards who have an app account, so a reminder can reach them.',
  'No portal account': 'Guards with no app account. No reminder can reach them until one is created.',
  'Never signed in': 'Guards who have an app account but have never signed in.',
  'Dormant (>14d)': 'Guards who signed in before, but not within the last 14 days.',
  'Active (last 14d)': 'Guards who signed in within the last 14 days.',
}

// A chip's text can be a whole sentence: let it wrap inside the pill.
const CHIP_WRAP = 'items-start whitespace-normal rounded-lg text-left'
// ewds-ok: the dormant share of a bar is a chart data colour (the legend beside the bars names it), not a text or background grey
const DORMANT_BAR = 'bg-gray-300'

const total = (s: StageSplit) => s.active + s.dormant
const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 100))
// Thousands separators — the coverage counts run to four figures and "1762"
// reads as noise next to "464". Number#toLocaleString is not a timezone call,
// so lint:tz allows it without a `timeZone` option.
const num = (n: number) => n.toLocaleString('en-PH')

// formatDatePHT (lib/datetime/pht.ts) already anchors internally
// (`new Date(iso + 'T12:00:00Z')`) — callers pass the plain YYYY-MM-DD date
// string, never a pre-suffixed one (that would double-append and parse as
// Invalid Date). Every call below passes the raw date string for that reason.

function VerdictChip({ data }: { data: FunnelPanelData }) {
  const v = data.verdict
  // Before the first nudge ever fires there are no cycles, so there is no
  // verdict to render — but the collapsed header is the only thing most
  // admins ever see, and a bare "Adoption funnel" with no chip reads as
  // broken rather than as not-started. Say so explicitly instead.
  if (!v) {
    return data.awaitingFirstFiring ? (
      <StatusChip tone="neutral" className={CHIP_WRAP}>
        Awaiting the first expiry-nudge firing — nothing to measure yet
      </StatusChip>
    ) : null
  }
  switch (v.kind) {
    case 'insufficient_data':
      return (
        <StatusChip tone="neutral" className={CHIP_WRAP}>
          Cycle 1 in progress — verdict on {formatDatePHT(v.verdictDate)}
        </StatusChip>
      )
    case 'no_nudges':
      // A completed cycle with zero nudges sent is a delivery failure (the
      // expiry-nudge cron probably didn't fire) — more urgent than, and
      // distinct from, "guards aren't reading/reachable". Red, not amber.
      return (
        <StatusChip tone="danger" className={CHIP_WRAP}>
          Cycle {v.cycleIndex}: no nudges were sent this cycle — check the expiry-nudge cron before reading anything into these numbers.
        </StatusChip>
      )
    case 'reach_bottleneck': {
      const readPct = Math.round(v.readRate * 100)
      return (
        <StatusChip tone="warning" icon="attention" className={CHIP_WRAP}>
          Cycle {v.cycleIndex}: bottleneck is reach ({v.selfSubmissions} self-submissions, {readPct}% read) — prioritize the email channel / account provisioning before more page polish
        </StatusChip>
      )
    }
    case 'healthy': {
      const readPct = Math.round(v.readRate * 100)
      return (
        <StatusChip tone="success" className={CHIP_WRAP}>
          Cycle {v.cycleIndex}: engagement healthy ({v.selfSubmissions} self-submissions, {readPct}% read) — page-level iteration worthwhile
        </StatusChip>
      )
    }
    default: {
      // Exhaustiveness guard: a 5th FunnelVerdict kind added later without a
      // case above is a compile error here, not a silently-wrong render.
      const _exhaustive: never = v
      return _exhaustive
    }
  }
}

// The funnel's "Nudged" stage only ever sees guards who already have a
// portal account — a guard with none can never appear anywhere below it.
// When that excluded slice is large enough to be the real ceiling on the
// programme, this banner is the PRIMARY thing an owner should see — ahead
// of (and louder than) the cycle verdict, which only ever judges the
// reachable minority. Same red as the `no_nudges` chip: both are "stop and
// look here before trusting anything else on this panel" states.
function CoverageBanner({ data }: { data: FunnelPanelData }) {
  const v = data.coverageVerdict
  if (v.kind !== 'provisioning_bottleneck') return null
  const reachPct = Math.round(v.reachRate * 100)
  return (
    <StatusChip tone="danger" className={CHIP_WRAP}>
      Only {num(data.coverage.reachable)} of {num(v.needingRenewal)} guards needing a renewal can be nudged ({reachPct}%) — {num(v.noAccount)} have no portal account. Provisioning is the ceiling, not page polish.
    </StatusChip>
  )
}

// Coverage breakdown for the expanded body — the standing population of
// every guard who currently needs a renewal, split by whether (and how)
// they can be reached at all. Renders regardless of the cycle/verdict state
// (even pre-first-firing) because it answers a question the funnel below
// can never answer: who is outside it entirely.
function CoverageBreakdown({ coverage }: { coverage: FunnelCoverage }) {
  const reachPct = coverage.needingRenewal === 0 ? 0 : Math.round((coverage.reachable / coverage.needingRenewal) * 100)
  const items: Array<{ label: string; value: number }> = [
    { label: 'Needing renewal', value: coverage.needingRenewal },
    { label: 'Reachable (has an account)', value: coverage.reachable },
    { label: 'No portal account', value: coverage.noAccount },
    { label: 'Never signed in', value: coverage.neverSignedIn },
    { label: 'Dormant (>14d)', value: coverage.dormant },
    { label: 'Active (last 14d)', value: coverage.active },
  ]
  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold text-foreground">
        Coverage — who can even be reached
        <MetricHint label="Coverage — who can even be reached" paragraphs={COVERAGE_HELP} />
      </p>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {items.map((it) => (
          <div key={it.label} className="rounded border bg-muted px-2 py-1.5">
            <p className="text-xs text-muted-foreground">
              {it.label}
              <MetricHint label={it.label} paragraphs={[COVERAGE_ITEM_HELP[it.label]]} />
            </p>
            <p className="text-sm font-semibold tabular-nums text-foreground">{num(it.value)}</p>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        The funnel below covers only the {num(coverage.reachable)} reachable guards ({reachPct}% of {num(coverage.needingRenewal)} needing a renewal) — it says nothing about the {num(coverage.noAccount)} who have no portal account at all.
      </p>
    </div>
  )
}

const HEADER_CLS = cn(TAP_MD, 'flex w-full flex-col items-stretch gap-2 px-4 py-3 text-left')

/** `data` is null when the funnel read failed (RenewalsTab caught it): the closed header stays, with the failed-read alert and a Retry. */
export default function AdoptionFunnelPanel({ data }: { data: FunnelPanelData | null }) {
  if (data === null) {
    return (
      <Panel as="div" className="space-y-3 p-0">
        <div className="px-4 pt-3"><span className="text-sm font-semibold">Adoption funnel</span></div>
        <div className="px-4 pb-4"><LoadFailedAlert what="the adoption funnel" /></div>
      </Panel>
    )
  }
  return <AdoptionFunnelBody data={data} />
}

function AdoptionFunnelBody({ data }: { data: FunnelPanelData }) {
  const [open, setOpen] = useState(false)
  const [cycleIdx, setCycleIdx] = useState(data.cycles.length - 1)
  const cycle = data.cycles[cycleIdx] ?? null
  const denom = cycle ? total(cycle.nudged) : 0
  // Both page-view-derived readings on this panel — the `visited` stage and the
  // organic-visitor count — undercount for any cycle that opened before
  // recording went live. One flag drives both disclosures.
  const visitsPartial = cycle != null && visitsUnderstated(cycle.window)
  const weeklyMax = Math.max(1, ...data.weekly.map((w) => w.self + w.supervisor))
  const weeklyTotalSelf = data.weekly.reduce((s, w) => s + w.self, 0)
  const weeklyTotalSupervisor = data.weekly.reduce((s, w) => s + w.supervisor, 0)

  return (
    <Panel as="div" className="p-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={HEADER_CLS}
        aria-expanded={open}
      >
        {data.coverageVerdict.kind === 'provisioning_bottleneck' && (
          <div className="flex">
            <CoverageBanner data={data} />
          </div>
        )}
        <div className="flex w-full items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">Adoption funnel</span>
            <VerdictChip data={data} />
          </div>
          <span aria-hidden className="text-xs text-muted-foreground">{open ? '▾' : '▸'}</span>
        </div>
      </button>

      {open && (
        <div className="space-y-5 border-t px-4 py-4">
          <CoverageBreakdown coverage={data.coverage} />
          {data.awaitingFirstFiring ? (
            <p className="text-sm text-muted-foreground">
              Awaiting the first expiry-nudge firing — the funnel populates from that day.
            </p>
          ) : cycle && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <label htmlFor="funnel-cycle" className="font-medium text-foreground">Cycle</label>
                <MetricHint label="Cycle" paragraphs={CYCLE_HELP} />
                <select
                  id="funnel-cycle"
                  className={cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-base md:text-sm')}
                  value={cycleIdx}
                  onChange={(e) => setCycleIdx(Number(e.target.value))}
                >
                  {data.cycles.map((c, i) => (
                    <option key={c.window.index} value={i}>
                      Cycle {c.window.index} · {formatDatePHT(c.window.startDate)} – {formatDatePHT(c.window.endDate)}
                    </option>
                  ))}
                </select>
                <span className="inline-flex items-center gap-1"><i className="h-2 w-2 rounded-sm bg-sky-500" aria-hidden /> active</span>
                <span className="inline-flex items-center gap-1"><i className={cn('h-2 w-2 rounded-sm', DORMANT_BAR)} aria-hidden /> dormant</span>
                <span>
                  · {cycle.organicVisitors} total visitors this cycle (incl. un-nudged)
                  {visitsPartial && <sup className="ml-0.5 font-semibold text-warning-fg" aria-hidden>†</sup>}
                </span>
              </div>

              <div className="space-y-2">
                {STAGES.map(({ key, label }) => {
                  const s = cycle[key]
                  const t = total(s)
                  // Page-view recording went live mid-way through cycle 1, so
                  // that cycle's `visited` bar is a floor. Flag the stage
                  // itself (a bare number here reads as measured) and explain
                  // it once in the footnote below.
                  const flagged = key === 'visited' && visitsPartial
                  return (
                    <div key={key} className="grid grid-cols-[10rem_1fr_6rem] items-center gap-2 text-xs">
                      <span className="text-muted-foreground">
                        {label}
                        {flagged && <sup className="ml-0.5 font-semibold text-warning-fg" aria-hidden>†</sup>}
                      </span>
                      <div className="h-4 rounded bg-muted overflow-hidden flex" role="img"
                           aria-label={
                             `${label}: ${t} of ${denom} (${s.active} active, ${s.dormant} dormant)` +
                             (flagged ? ` — undercounted, visits were only recorded from ${formatDatePHT(VISITS_RECORDED_FROM)}` : '')
                           }>
                        <div className="bg-sky-500 h-full" style={{ width: `${pct(s.active, denom)}%` }} />
                        <div className={cn(DORMANT_BAR, 'h-full')} style={{ width: `${pct(s.dormant, denom)}%` }} />
                      </div>
                      <span className="text-right tabular-nums text-foreground">{t} · {pct(t, denom)}%</span>
                    </div>
                  )
                })}
                {visitsPartial && (
                  <p className="text-xs leading-snug text-warning-fg">
                    <span aria-hidden>† </span>
                    Visits recorded from <PhtDate ymd={VISITS_RECORDED_FROM} />. Page-view tracking
                    shipped on this cycle’s opening day but was silently rejecting every guard’s
                    write until it was fixed on <PhtDate ymd={VISITS_RECORDED_FROM} /> — so for the
                    first days of this cycle the marked readings (“Visited My Documents” and the
                    visitor count above) recorded essentially nothing. Treat them as floors, not
                    counts. Nudged, Read, Submitted and Renewal approved do not depend on page
                    views and are unaffected; later cycles are fully instrumented.
                  </p>
                )}
              </div>

              <div className="grid gap-4 sm:grid-cols-3 text-xs">
                <div>
                  <p className="font-medium text-foreground mb-1.5">Submissions / week (self vs supervisor)</p>
                  {/* role="img" + aggregate aria-label (ThroughputCard pattern,
                      recert-analytics-ui.tsx) — the per-bar `title` attributes
                      below are a mouse-hover convenience only; a screen reader
                      gets the whole chart's story from this one label instead
                      of walking 8 empty divs. */}
                  <div
                    role="img"
                    aria-label={`Submissions over the last ${data.weekly.length} weeks: ${weeklyTotalSelf} self-submitted, ${weeklyTotalSupervisor} supervisor-submitted`}
                    className="flex items-end gap-1 h-16"
                  >
                    {data.weekly.map((wk) => (
                      <div key={wk.weekStart} className="flex-1 flex flex-col justify-end gap-px"
                           title={`${formatDatePHT(wk.weekStart)}: ${wk.self} self, ${wk.supervisor} supervisor`}>
                        <div className="bg-sky-500 rounded-t-sm" style={{ height: `${(wk.self / weeklyMax) * 100}%` }} />
                        <div className={DORMANT_BAR} style={{ height: `${(wk.supervisor / weeklyMax) * 100}%` }} />
                      </div>
                    ))}
                  </div>
                </div>
                <div>
                  <p className="font-medium text-foreground mb-1.5">
                    Nudge → submit lag
                    <MetricHint label="Nudge → submit lag" paragraphs={LAG_HELP} />
                  </p>
                  <p className="text-muted-foreground">
                    {cycle.lagDaysMedian == null
                      ? 'No self-submissions from nudged guards yet this cycle.'
                      : <>median <span className="font-semibold">{cycle.lagDaysMedian}d</span> · p90 <span className="font-semibold">{cycle.lagDaysP90}d</span></>}
                  </p>
                </div>
                <div>
                  <p className="font-medium text-foreground mb-1.5">Reject reasons (self, last 90d)</p>
                  {data.rejectReasons.length === 0
                    ? <p className="text-muted-foreground">No rejected self-submissions.</p>
                    : (
                      <ul className="space-y-0.5 text-muted-foreground">
                        {data.rejectReasons.map((r) => (
                          <li key={r.reason} className="flex justify-between gap-2">
                            <span className="truncate">{r.reason}</span>
                            <span className="tabular-nums">{r.count}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </Panel>
  )
}
