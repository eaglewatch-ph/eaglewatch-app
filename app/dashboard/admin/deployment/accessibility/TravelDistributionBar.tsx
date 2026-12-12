'use client'

// The A -> F grade distribution bar.
//
// dataviz rules applied: ORDINAL one-hue ramp (validated — see GRADE_RAMP in
// travel-bands.ts), direct on-segment labels instead of a detached legend, a
// 2px surface gap between segments, % in the tooltip, an empty state, and a
// table view underneath so identity is never colour-alone. No entrance
// animation. Every segment — and every Guards count in the table view —
// deep-links the guard list below to that grade.

import Link from 'next/link'
import { Panel } from '@/components/ui/panel'
import { GRADE_RAMP, GRADE_RAMP_INK, TRAVEL_BANDS, type TravelGrade } from '@/lib/accessibility/travel-bands'
import type { GradeSlice } from '@/lib/accessibility/travel-stats'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Below this share a segment is too narrow to hold its own label legibly. */
const INLINE_LABEL_MIN_PCT = 8

function bandLabel(grade: TravelGrade): string {
  return TRAVEL_BANDS.find((b) => b.grade === grade)?.label ?? ''
}

export default function TravelDistributionBar({
  distribution, activeGrade, hrefForGrade,
}: {
  distribution: GradeSlice[]
  activeGrade: string | null
  hrefForGrade: (grade: TravelGrade) => string
}) {
  const total = distribution.reduce((sum, d) => sum + d.count, 0)

  if (total === 0) {
    return (
      <Panel title="Grade distribution">
        <p className="text-sm text-muted-foreground">
          No graded guards yet. Find home addresses on the map or collect the guards&apos; own travel times to fill this.
        </p>
      </Panel>
    )
  }

  return (
    <Panel title="Grade distribution" actions={<span className="text-xs text-muted-foreground tabular-nums">{total} graded</span>}>
      <p className="-mt-1 text-xs text-muted-foreground">Click a number to list those guards below.</p>

      {/* The bar. gap-0.5 (2px) is the surface gap between adjacent fills.
          min-h-[44px] (reverting to h-9 at md) keeps every segment link a
          real touch target below md — the fixed h-9 alone would clip a
          taller flex item under overflow-hidden. */}
      <div className="mt-3 flex min-h-[44px] md:h-9 w-full gap-0.5 overflow-hidden rounded" role="list">
        {distribution.filter((d) => d.count > 0).map((d) => (
          <Link
            key={d.grade}
            role="listitem"
            href={hrefForGrade(d.grade)}
            title={`Grade ${d.grade} (${bandLabel(d.grade)}) — ${d.count} guards, ${d.pct}%`}
            aria-label={`Filter to grade ${d.grade}, ${d.count} guards, ${d.pct} percent`}
            style={{ width: `${d.pct}%`, backgroundColor: GRADE_RAMP[d.grade], color: GRADE_RAMP_INK[d.grade] }}
            className={cn(TAP_MD, `flex min-w-[1.5rem] items-center justify-center text-xs font-semibold tabular-nums transition-opacity hover:opacity-90 ${
              activeGrade && activeGrade !== d.grade ? 'opacity-40' : ''
            }`)}
          >
            {d.pct >= INLINE_LABEL_MIN_PCT ? `${d.grade} · ${d.count}` : d.grade}
          </Link>
        ))}
      </div>

      {/* Table view — the accessible equivalent, and the relief the sub-3:1
          fill contrast obligates for the light end of the ramp. */}
      <table className="mt-3 w-full text-xs">
        <caption className="sr-only">Guards per travel-grade band</caption>
        <thead>
          <tr className="text-left text-muted-foreground">
            <th scope="col" className="py-1 font-medium">Grade</th>
            <th scope="col" className="py-1 font-medium">One-way travel</th>
            <th scope="col" className="py-1 text-right font-medium">Guards</th>
            <th scope="col" className="py-1 text-right font-medium">Share</th>
          </tr>
        </thead>
        <tbody>
          {distribution.map((d) => (
            <tr
              key={d.grade}
              aria-current={activeGrade === d.grade ? 'true' : undefined}
              className={`border-t ${activeGrade === d.grade ? 'bg-muted' : ''}`}
            >
              <th scope="row" className="py-1 text-left font-semibold">
                <span
                  aria-hidden="true"
                  className="mr-1.5 inline-block h-2 w-2 rounded-sm align-middle"
                  style={{ backgroundColor: GRADE_RAMP[d.grade] }}
                />
                {d.grade}
              </th>
              <td className="py-1 text-muted-foreground">{bandLabel(d.grade)}</td>
              <td className="py-1 text-right tabular-nums">
                {d.count > 0 ? (
                  <Link
                    href={hrefForGrade(d.grade)}
                    aria-label={
                      activeGrade === d.grade
                        ? `Clear the grade ${d.grade} filter`
                        : `Show the ${d.count} grade ${d.grade} guards in the list below`
                    }
                    title={activeGrade === d.grade ? 'Clear this grade filter' : `Show grade ${d.grade} guards below`}
                    className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}
                  >
                    {d.count}
                  </Link>
                ) : (
                  <span>{d.count}</span>
                )}
              </td>
              <td className="py-1 text-right text-muted-foreground tabular-nums">{d.pct}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  )
}
