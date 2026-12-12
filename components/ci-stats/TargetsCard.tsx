import Link from 'next/link'
import { ChartCard } from '@/components/stats/ChartCard'
import { Bullet } from '@/components/stats/BulletChart'
import { TAP_MD } from '@/lib/ui/tap-target'
import { fmtPctRound } from '@/lib/ci-stats/format'
import { basisRowLabel } from '@/lib/stats/basis'
import { CI_TARGET_ROW_BASIS, ciTargetRowBasis, ciPageBasis } from '@/lib/ci-stats/basis'
import type { Basis, CiStatsResult, Targets } from '@/lib/ci-stats/types'
export function TargetsCard({ kpis, quality, targets, isAdmin, pageBasis, onViewAll, showTable, onToggleTable }: { kpis: CiStatsResult['kpis']; quality: CiStatsResult['quality']; targets: Targets; isAdmin: boolean; pageBasis: Basis; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const share = (n: number, d: number) => (d ? n / d : null)
  // The last four rows are properties of the incidents in the COHORT, and the cohort
  // moves with the page's Basis toggle — so the date they name has to move with it too.
  // They were hardcoded 'incident', which meant that on a filed- or resolved-basis page
  // the row label, the twin's "Counted by" column and the accessible summary all named a
  // date the number had not been counted on.
  const rowBasis = (row: (typeof CI_TARGET_ROW_BASIS)[keyof typeof CI_TARGET_ROW_BASIS]) => ciTargetRowBasis(row, ciPageBasis(pageBasis))
  // This card is the one place on the page where rows genuinely disagree about which date
  // they are measured on: the first two count staff work and so read the resolved and
  // emailed windows (ci_stats' res_w / mail_w), while the last four are properties of the
  // incidents in the cohort. That is why its declaration is `perRow` — and a `perRow`
  // declaration is only honest if the rows themselves say which date each is on.
  const rows = [
    { label: `Resolved within ${targets.resolve_days} d`, value: share(kpis.within_target, kpis.resolved_n), target: targets.resolved_within_share, basis: rowBasis(CI_TARGET_ROW_BASIS.resolved_within) },
    { label: `Emailed within ${targets.email_days} d of resolving`, value: share(kpis.lag_within, kpis.lag_n), target: 0.9, basis: rowBasis(CI_TARGET_ROW_BASIS.emailed_within) },
    { label: 'Filed within 24 h', value: share(quality.filed_within_24h, quality.total), target: targets.filed_within_24h, basis: rowBasis(CI_TARGET_ROW_BASIS.filed_within_24h) },
    { label: 'CCTV form on file when requested', value: share(quality.cctv_form_num, quality.cctv_form_den), target: targets.cctv_form, basis: rowBasis(CI_TARGET_ROW_BASIS.cctv_form) },
    { label: 'Photos attached', value: share(quality.photos, quality.total), target: targets.photo_rate, basis: rowBasis(CI_TARGET_ROW_BASIS.photo_rate) },
    { label: 'Time spent filled', value: share(quality.time_spent, quality.total), target: targets.time_spent, basis: rowBasis(CI_TARGET_ROW_BASIS.time_spent) },
  ]
  const table = { columns: ['Measure', 'Actual', 'Target', 'Counted by'], rows: rows.map((r) => [r.label, r.value == null ? null : fmtPctRound(r.value), fmtPctRound(r.target), basisRowLabel(r.basis)]) }
  // A zero denominator is neither met nor missed: it is excluded from the met
  // count AND from the total that count is quoted against, then reported
  // separately. Counting it as "not met" turned "no CCTV was requested" into a
  // failed service level. `Bullet` already renders it as "—" / "no data".
  // ...which is also what decides whether the card has anything to draw. `kpis.total`
  // (the INCIDENT cohort) blanked the whole card whenever the window held no incidents —
  // even with cases resolved or emailed in it, i.e. with the first two rows, the ones
  // this card exists to report, perfectly measurable. A card is empty when no row has a
  // denominator, not when one particular row's does not.
  const measurable = rows.filter((r): r is (typeof rows)[number] & { value: number } => r.value !== null)
  const met = measurable.filter((r) => r.value >= r.target).length
  const naCount = rows.length - measurable.length
  const summary = `${met} of ${measurable.length}${naCount ? ' measurable' : ''} targets met. ${rows.map((r) => `${r.label} is counted by ${basisRowLabel(r.basis)}`).join('; ')}.`
    + (naCount ? ` ${naCount} ${naCount === 1 ? 'has' : 'have'} nothing to measure for these filters and ${naCount === 1 ? 'is' : 'are'} shown as a dash.` : '')
  return (
    <ChartCard id="targets" title="Against targets" tag="internal" hint={<span>bands poor / ok / good · marker = target{isAdmin && <> · <Link href="/dashboard/admin/settings/ci-stats-targets" className={`${TAP_MD} inline-flex items-center text-blue-700 hover:underline`}>edit</Link></>}</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={measurable.length ? 'ready' : 'empty'} emptyText="Nothing to measure against a target in this view."
      summary={summary}>
      <div className="grid gap-2">{rows.map((r) => <Bullet key={r.label} label={`${r.label} (${basisRowLabel(r.basis)})`} value={r.value} target={r.target} format={fmtPctRound} />)}<p className="text-xs text-gray-500">The same targets feed the notable-changes rules and the morning digest.</p></div>
    </ChartCard>
  )
}
