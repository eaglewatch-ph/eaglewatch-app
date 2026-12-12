'use client'
// components/uir-stats/TargetsCard.tsx — the five app_settings targets against what the
// current filter actually achieved, each as a bullet chart (a bar, a target tick, a
// qualitative band). CSS only; five rows do not warrant a charting library.
import { useMemo } from 'react'
import Link from 'next/link'
import { fmtInt } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import type { UirStatsTargets } from '@/lib/uir-stats/targets'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Props = {
  result: UirStatsResult
  targets: UirStatsTargets
  isAdmin: boolean
  showTable: boolean
  onToggleTable: (id: string) => void
  onViewAll?: (id: string) => void
}

type BulletRow = {
  key: string
  label: string
  /**
   * Actual and target on the same scale; `scale` is the axis maximum.
   * `actual` is null when the measure has no denominator for this filter — a
   * period with nothing decided yet, no photos-eligible reports, or no Red/Blue
   * incidents. That is "not applicable", never 0 %: it draws no bar, and it is
   * neither met nor missed (see `Bullet`, `missed` and the card summary).
   */
  actual: number | null
  target: number
  scale: number
  fmt: (v: number) => string
  /** True when higher is better. `pendingAlert` is the one row where lower is better. */
  higherIsBetter: boolean
}

function Bullet({ r }: { r: BulletRow }) {
  const pctOf = (v: number) => `${Math.max(0, Math.min(100, (v / r.scale) * 100))}%`
  const actual = r.actual
  const na = actual === null
  const met = !na && (r.higherIsBetter ? actual >= r.target : actual <= r.target)
  return (
    // role="img" + one aria-label per row, matching components/stats/BulletChart.tsx:
    // the bar and the numbers are decorative once the label states the reading, and
    // it is the one place the "neither met nor missed" case can be said in words.
    <div role="img"
      aria-label={na
        ? `${r.label}: no data for this filter, so its target of ${r.fmt(r.target)} is neither met nor missed.`
        : `${r.label}: ${r.fmt(actual)} against a target of ${r.fmt(r.target)}, ${met ? 'met' : 'not met'}.`}
      className="grid grid-cols-[minmax(0,150px)_1fr_auto] items-center gap-2 px-1 py-1 md:grid-cols-[minmax(0,200px)_1fr_auto]">
      <span className="truncate text-[13px]">{r.label}</span>
      <span className="relative h-[14px] rounded bg-gray-100" aria-hidden="true">
        {!na && (
          <i data-testid={`bullet-${r.key}`} className={cn('absolute inset-y-[3px] left-0 block rounded-sm', met ? 'bg-emerald-600' : 'bg-amber-600')}
            style={{ width: pctOf(actual) }} />
        )}
        <i data-testid={`target-${r.key}`} className="absolute inset-y-0 block w-[2px] bg-gray-900" style={{ left: pctOf(r.target) }} />
      </span>
      <span className={cn('text-right text-[13px] font-semibold tabular-nums', na ? 'text-gray-500' : met ? 'text-emerald-700' : 'text-amber-700')}>
        {na ? '—' : r.fmt(actual)}<small className="ml-1 font-medium text-gray-500">/ {r.fmt(r.target)}</small>
      </span>
    </div>
  )
}

export function TargetsCard({ result, targets, isAdmin, showTable, onToggleTable, onViewAll }: Props) {
  const k = result.kpis
  const rows = useMemo<BulletRow[]>(() => {
    // Null, not 0 — same contract as components/ci-stats/TargetsCard.tsx. A clean
    // period used to report 0 % here and read as five missed service levels.
    const share = (num: number, den: number) => (den ? num / den : null)
    const perGd = share(k.total, result.guard_days.days)
    const pctFmt = (v: number) => `${(v * 100).toFixed(0)} %`
    return [
      { key: 'per_guard_day', label: 'UIRs per guard-day', actual: perGd, target: targets.perGuardDay,
        scale: Math.max(perGd ?? 0, targets.perGuardDay) * 1.25 || 1, fmt: (v) => v.toFixed(2), higherIsBetter: true },
      { key: 'within_24h', label: 'Decided within 24 h', actual: share(k.within_24h, k.decided), target: targets.within24h,
        scale: 1, fmt: pctFmt, higherIsBetter: true },
      { key: 'photo_rate', label: 'Reports with photos', actual: share(k.with_photo, k.total), target: targets.photoRate,
        scale: 1, fmt: pctFmt, higherIsBetter: true },
      { key: 'agency_rb', label: 'Red + Blue agency-notified', actual: share(k.red_blue_agency, k.red_blue), target: targets.agencyNotifiedRb,
        scale: 1, fmt: pctFmt, higherIsBetter: true },
      { key: 'pending_alert', label: 'Pending (alert level)', actual: k.pending, target: targets.pendingAlert,
        scale: Math.max(k.pending, targets.pendingAlert) * 1.25 || 1, fmt: (v) => fmtInt(v), higherIsBetter: false },
    ]
  }, [k, targets, result.guard_days.days])

  // A row with no denominator is excluded from target-failure interpretation
  // entirely: it is not counted as missed, and not counted in the total the
  // misses are quoted against — it is reported separately as "nothing to measure".
  const measurable = rows.filter((r): r is BulletRow & { actual: number } => r.actual !== null)
  const missed = measurable.filter((r) => (r.higherIsBetter ? r.actual < r.target : r.actual > r.target)).length
  const naCount = rows.length - measurable.length
  const table: ChartTable = { columns: ['Measure', 'Actual', 'Target'], rows: rows.map((r) => [r.label, r.actual === null ? null : r.fmt(r.actual), r.fmt(r.target)]) }

  const headline = measurable.length === 0
    ? 'None of the five service levels can be measured for the current filter.'
    : missed === 0
      ? `Every ${naCount ? 'measurable ' : ''}target is being met for the current filter.`
      : `${missed} of the ${measurable.length}${naCount ? ' measurable' : ''} service levels ${missed === 1 ? 'is' : 'are'} short for the current filter; the black tick on each bar marks where it should be.`
  const naNote = naCount === 0
    ? ''
    : ` ${naCount} ${naCount === 1 ? 'has' : 'have'} nothing to measure for this filter and ${naCount === 1 ? 'is' : 'are'} shown as a dash — neither met nor missed.`

  return (
    <ChartCard id="targets" title="Against target" tag="internal" table={table} showTable={showTable}
      onToggleTable={onToggleTable} onViewAll={onViewAll} state="ready"
      hint={isAdmin
        ? <Link href="/dashboard/admin/settings/uir-stats-targets" className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>Edit targets →</Link>
        : <span>Targets are set by an administrator.</span>}
      summary={headline + naNote}>
      <div className="grid grid-cols-1">
        {rows.map((r) => <Bullet key={r.key} r={r} />)}
      </div>
      <p className="text-xs text-gray-500">The bar is the actual figure; the black tick is the target. Green means met; a dash means there was nothing to measure.</p>
    </ChartCard>
  )
}
