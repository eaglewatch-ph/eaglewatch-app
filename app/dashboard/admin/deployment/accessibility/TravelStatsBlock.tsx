'use client'

// The statistics band above the Travel Grades table: 6 metric tiles, the grade
// distribution bar, the longest-commute detachment leaderboard, and the
// mode-of-transport breakdown. Every number comes from the SAME row fetch the
// table used — no second query.

import Link from 'next/link'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { Panel } from '@/components/ui/panel'
import { formatMinutes, GRADE_RAMP, TRAVEL_BANDS, TRAVEL_GRADES, type TravelGrade } from '@/lib/accessibility/travel-bands'
import type { TravelStats } from '@/lib/accessibility/travel-stats'
import type { TravelTrend } from '@/lib/accessibility/travel-trend'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { MetricTile, type Tone } from './AccessibilityMetricStrip'
import TravelDistributionBar from './TravelDistributionBar'

type Tile = { label: string; value: string | number; tone: Tone; hint?: string; spark?: Array<number | null> }

export default function TravelStatsBlock({
  stats, activeGrade, hrefForGrade, hrefForDetachment, trend,
}: {
  stats: TravelStats
  activeGrade: string | null
  hrefForGrade: (grade: TravelGrade) => string
  hrefForDetachment: (detachmentId: string) => string
  trend: TravelTrend
}) {
  const tiles: Tile[] = [
    {
      label: 'Travel time doubtful',
      value: stats.flaggedCount,
      tone: stats.flaggedCount > 0 ? 'danger' : 'success',
      hint: 'guard and map 2 or more bands apart',
      spark: trend.flagged,
    },
    {
      label: 'Coverage',
      value: `${stats.coveragePct}%`,
      tone: stats.coveragePct >= 80 ? 'success' : 'warning',
      hint: `${stats.gradedCount} of ${stats.totalCount} graded`,
      spark: trend.coverage,
    },
    {
      label: 'Median one-way',
      value: formatMinutes(stats.medianMinutes),
      tone: 'neutral',
      hint: 'across graded guards',
    },
    {
      label: 'Long commutes',
      value: `${stats.longCommutePct}%`,
      tone: 'warning',
      hint: 'grade E or F (over 2 h)',
    },
    {
      label: 'Guard and map agree',
      value: stats.agreementPct === null ? '—' : `${stats.agreementPct}%`,
      tone: 'neutral',
      hint: 'among guards we can check',
    },
    {
      label: 'No grade yet',
      value: stats.ungradedCount,
      tone: stats.ungradedCount > 0 ? 'warning' : 'success',
      hint: 'no travel time from the guard and no usable map location',
    },
    {
      label: 'Road time checked',
      value: `${stats.routedCount}/${stats.routablePreciseCount}`,
      tone: stats.routablePreciseCount > 0 && stats.routedCount / stats.routablePreciseCount >= 0.9 ? 'success' : 'neutral',
      hint: 'exactly placed homes with a road route',
    },
  ]

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
        {tiles.map((t) => (
          <MetricTile
            key={t.label} label={t.label} value={t.value} tone={t.tone} hint={t.hint}
            aside={t.spark && <TrendSparkline points={t.spark} color="text-muted-foreground" width={56} height={14} />}
          />
        ))}
      </div>

      <TravelDistributionBar
        distribution={stats.distribution}
        activeGrade={activeGrade}
        hrefForGrade={hrefForGrade}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <LongestCommuteCard stats={stats} hrefForDetachment={hrefForDetachment} />
        <TransportMixCard stats={stats} />
      </div>
    </div>
  )
}

function LongestCommuteCard({ stats, hrefForDetachment }: {
  stats: TravelStats
  hrefForDetachment: (detachmentId: string) => string
}) {
  return (
    <Panel title="Longest-commute detachments">
      <p className="-mt-1 text-xs text-muted-foreground">Minimum 5 graded guards to appear.</p>
      {stats.leaderboard.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">
          No detachment yet has 5 graded guards. Grade more of the roster to populate this.
        </p>
      ) : (
        <table className="mt-3 w-full text-xs">
          <thead>
            <tr className="text-left text-muted-foreground">
              <th scope="col" className="py-1 font-medium">Detachment</th>
              <th scope="col" className="py-1 text-right font-medium">Guards</th>
              <th scope="col" className="py-1 text-right font-medium">Median</th>
              <th scope="col" className="py-1 text-right font-medium">E–F</th>
            </tr>
          </thead>
          <tbody>
            {stats.leaderboard.map((l) => (
              <tr key={l.detachmentId} className="border-t">
                <td className="py-1.5">
                  <Link href={hrefForDetachment(l.detachmentId)} className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline')}>
                    {l.detachmentName}
                  </Link>
                </td>
                <td className="py-1.5 text-right tabular-nums">{l.guardCount}</td>
                <td className="py-1.5 text-right tabular-nums">{formatMinutes(l.medianMinutes)}</td>
                <td className="py-1.5 text-right tabular-nums">{l.longSharePct}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  )
}

/** "≤ 30 min: 3 guards (60%)": the band, how many of the mode's graded guards fall in it, and their share. */
function segmentLabel(grade: TravelGrade, n: number, graded: number): string {
  const label = TRAVEL_BANDS.find((b) => b.grade === grade)?.label ?? grade
  return `${label}: ${n} guard${n === 1 ? '' : 's'} (${Math.round((n / graded) * 100)}%)`
}

export function TransportMixCard({ stats }: { stats: TravelStats }) {
  const top = stats.transportMix.slice(0, 6)
  return (
    <Panel title="Mode of transport">
      <p className="-mt-1 text-xs text-muted-foreground">
        One-way travel time per declared mode, shortest (light) to longest (dark). The number is how many guards declared the mode; a guard with
        two modes counts under each; guards without a graded time are left out of the bar.
      </p>
      {/* Legend: the same swatch + band label pairing as the Grade distribution table, so a bar segment is readable without hovering. */}
      <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground" aria-label="Travel-time bands">
        {TRAVEL_BANDS.map((b) => (
          <li key={b.grade} className="inline-flex items-center gap-1">
            <span aria-hidden="true" className="inline-block h-2 w-2 rounded-sm" style={{ backgroundColor: GRADE_RAMP[b.grade] }} />
            {b.label}
          </li>
        ))}
      </ul>
      {top.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">No guard has declared a mode of transport yet.</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {top.map((m) => {
            const graded = TRAVEL_GRADES.reduce((sum, g) => sum + m.bands[g], 0)
            return (
              <li key={m.mode}>
                <div className="flex items-baseline justify-between text-xs">
                  <span>{m.mode}</span>
                  <span className="text-muted-foreground tabular-nums">{m.count}</span>
                </div>
                <div className="mt-1 flex h-2 w-full gap-0.5 overflow-hidden rounded-sm bg-muted">
                  {graded > 0 && TRAVEL_GRADES.filter((g) => m.bands[g] > 0).map((g) => (
                    <span
                      key={g}
                      role="img"
                      title={segmentLabel(g, m.bands[g], graded)}
                      aria-label={segmentLabel(g, m.bands[g], graded)}
                      style={{ width: `${(m.bands[g] / graded) * 100}%`, backgroundColor: GRADE_RAMP[g] }}
                    />
                  ))}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </Panel>
  )
}
