'use client'
// components/admin/deployment-stats/HandoverPanel.tsx
// Informational card explaining the sheet -> app data handover for the Deployment Statistics page.
// The essay is long, so it sits in a collapsed disclosure (U6): the card shows its title, one line, and a
// button (aria-expanded / aria-controls, 44px on touch) that opens the rest. Only ever mounted inside the
// already-client OverviewTab tree.
import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { APP_ERA_START, METRIC_COVERAGE, SHEET_ERA_END } from '@/lib/deployment-stats/coverage'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Distinct (appStart, reliableFrom) pairs across the registry, each with the
 *  list of metric labels that share it. Metrics with no app-side data at all
 *  (`appStart: null` — the sheet-only HR funnel, accessibility categories,
 *  barracks occupancy) are skipped; they have nothing to report here. */
function buildAppStartPairs(): Array<{ appStart: string; reliableFrom: string | null; labels: string[] }> {
  const byPair = new Map<string, { appStart: string; reliableFrom: string | null; labels: string[] }>()
  for (const coverage of Object.values(METRIC_COVERAGE)) {
    if (coverage.appStart === null) continue
    const key = `${coverage.appStart}::${coverage.reliableFrom ?? ''}`
    const existing = byPair.get(key)
    if (existing) existing.labels.push(coverage.label)
    else byPair.set(key, { appStart: coverage.appStart, reliableFrom: coverage.reliableFrom, labels: [coverage.label] })
  }
  return [...byPair.values()].sort((a, b) => a.appStart.localeCompare(b.appStart))
}

export function HandoverPanel() {
  const pairs = buildAppStartPairs()
  const [open, setOpen] = useState(false)
  const bodyId = useId()

  return (
    <div className="min-w-0 rounded-lg border border-l-4 border-l-amber-400 bg-card p-4">
      <h3 className="text-sm font-medium">Sheet → app handover</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        The hand-encoded sheet stops on {SHEET_ERA_END}; the app's own numbers take over from there.
      </p>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={bodyId}
        className={cn('mt-1 inline-flex items-center gap-1 rounded-md text-xs font-medium text-primary underline-offset-2 hover:underline', TAP_MD)}
      >
        <ChevronDown aria-hidden="true" className={cn('h-3.5 w-3.5 transition-transform', open && 'rotate-180')} />
        {open ? 'Hide the handover details' : 'Read the handover details'}
      </button>
      <div id={bodyId} hidden={!open} className="mt-2 space-y-2 text-xs text-muted-foreground">
        <p>
          The hand-encoded sheet stops on {SHEET_ERA_END}. App-era numbers exist
          before that — the backfill reaches back to {APP_ERA_START} — but the app
          was not actually in day-to-day use yet: guard movements only became
          reliable from 2026-05-28, and demand snapshots (temporary out, lacking
          relievers) from 2026-06-11.
        </p>
        <p>
          The two eras overlap on only 4 days, all inside that ramp — on those days
          movement-in reads about 24.3 a day on the sheet versus 0.3 a day in the
          app. Because of that gap, the sheet and app series are always drawn as
          separate lines and are never validated against each other.
        </p>
        {pairs.length > 0 && (
          <div>
            <p className="font-medium text-foreground">App data start vs. reliable-from, by metric</p>
            <ul className="mt-1 space-y-0.5 sm:columns-2 sm:gap-6">
              {pairs.map((p) => (
                <li key={`${p.appStart}-${p.reliableFrom ?? ''}`}>
                  <span className="tabular-nums">{p.appStart}</span>
                  {p.reliableFrom && p.reliableFrom !== p.appStart && (
                    <>
                      {' '}(reliable from <span className="tabular-nums">{p.reliableFrom}</span>)
                    </>
                  )}
                  {': '}
                  {p.labels.join(', ')}
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="pt-1">
          Legend: dashed gray = sheet era · faded = app ramp · solid = reliable app data.
        </p>
      </div>
    </div>
  )
}
