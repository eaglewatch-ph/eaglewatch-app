// Shared generic block (plan Task 11b Step 3 / amendments D13) — plain
// { key, label, num, den, target } gauges, no lib/ci-stats/* import.
import type { ReactNode } from 'react'
import { ChartCard } from './ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Gauge = { key: string; label: string; num: number; den: number; target: number }

// No `unit` prop here (unlike this directory's other generic cards) — a gauge
// measures a rate, not a count of a named thing, so there is no noun to plug
// into a default. The fallback below is deliberately noun-free so this generic
// card still can't print another feature's noun; callers may override.
const DEFAULT_EMPTY = 'No data available for this period. Try a wider period or clear a filter.'

const asPct = (ratio: number) => `${Math.round(ratio * 100)} %`

export function QualityGauges({ id, gauges, emptyText, hint, activeKeys, onPick, onViewAll, showTable, onToggleTable }: {
  id: string
  gauges: Gauge[]
  emptyText?: string
  /** Overridable because what a pick DOES is the caller's choice, and the hint is the
   *  one place the reader is told. The default describes a plain drill. */
  hint?: ReactNode
  /**
   * The gauges currently narrowing the page. Supplying it is what makes these
   * toggles: each gauge then carries `aria-pressed` and an active outline, and a
   * second pick is expected to clear. Omitted, the gauges stay plain buttons and
   * announce no state — which is the honest shape when a pick only opens a drill.
   *
   * It exists because the CI page's three real filters set the SAME value every
   * time and never cleared, with nothing in the accessibility tree saying which
   * were on: a screen-reader user could turn a filter on and get no way to learn
   * it was on, let alone turn it off. The uir-stats sibling has toggled and marked
   * state since it shipped.
   */
  activeKeys?: readonly string[]
  onPick?: (key: string) => void
  onViewAll?: (id: string) => void
  showTable: boolean
  onToggleTable: (id: string) => void
}) {
  // One derivation feeds the rings, the table twin and the sr-only summary, so
  // they cannot disagree. A zero denominator is "not applicable", never 0 % — a
  // CI period with incidents but no CCTV requests used to draw an amber 0 %
  // against a 100 % target while this card's own table twin showed "—". `share`
  // is null there and every reader below renders it as "—" / "no data"; it is
  // also excluded from met/missed interpretation (see `na` in the ring).
  const rows = gauges.map((g) => ({ ...g, share: g.den ? g.num / g.den : null, on: activeKeys?.includes(g.key) ?? false }))
  const table = { columns: ['Measure', 'Count', 'Of', 'Share', 'Target'], rows: rows.map((g) => [g.label, g.num, g.den, g.share === null ? null : asPct(g.share), asPct(g.target)]) }
  const active = rows.filter((g) => g.on)
  return (
    <ChartCard id={id} title="Report quality" tag="client" hint={hint ?? <span>tap a gauge for the detail</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.some((g) => g.den) ? 'ready' : 'empty'} emptyText={emptyText ?? DEFAULT_EMPTY}
      // Which filters are ON belongs in the summary as well as on each control: a
      // reader who arrives at the card after setting one elsewhere would otherwise
      // have to walk all six buttons to find out.
      summary={`${rows.map((g) => `${g.label} ${g.share === null ? 'no data' : `${Math.round(g.share * 100)}%`}`).join(', ')}${active.length ? `. Filtering by ${active.map((g) => g.label).join(' and ')}.` : ''}`}>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {rows.map((g) => {
          const share = g.share
          const na = share === null
          // Neither met nor missed when there is nothing to measure: no progress
          // arc is drawn at all, so the ring cannot read as a missed target.
          const ok = !na && share >= g.target
          const r = 26, c = 2 * Math.PI * r
          // The ring's arc is clamped to a full circle -- num > den is a real
          // data-quality signal, not a rendering bug, so the printed percentage
          // below keeps showing the true (possibly >100 %) share; only the SVG
          // stroke, which cannot overdraw past a full circle, is clamped.
          const ringShare = na ? 0 : Math.max(0, Math.min(1, share))
          const body = (
            <>
              <svg viewBox="0 0 64 64" className="h-16 w-16" role="img" aria-label={na ? `${g.label} no data, target ${Math.round(g.target * 100)} percent` : `${g.label} ${Math.round(share * 100)} percent, target ${Math.round(g.target * 100)} percent`}>
                <circle cx="32" cy="32" r={r} fill="none" stroke="#e5e7eb" strokeWidth="7" />
                {!na && <circle cx="32" cy="32" r={r} fill="none" stroke={ok ? '#047857' : '#b45309'} strokeWidth="7" strokeDasharray={`${c * ringShare} ${c}`} transform="rotate(-90 32 32)" strokeLinecap="round" />}
                <text x="32" y="36" textAnchor="middle" fontSize="13" fontWeight="700" fill={na ? '#6b7280' : '#111827'}>{na ? '—' : `${Math.round(share * 100)}%`}</text>
              </svg>
              <span className="text-[11px] leading-tight text-gray-700">{g.label}</span>
              <span className="text-[10px] text-gray-500">target {Math.round(g.target * 100)}%</span>
            </>
          )
          // A zero-denominator gauge has nothing to drill into -- clicking it would
          // set a filter and land on a guaranteed-empty page. Render it as the same
          // non-interactive dashed-border block the uir-stats sibling uses for its
          // non-filter gauges, so "this is not clickable" reads the same everywhere.
          return na
            ? <div key={g.key} className="grid justify-items-center gap-1 rounded border border-dashed p-1 text-center" title={`${g.label}: nothing to measure for this period`}>{body}</div>
            : <button key={g.key} type="button" onClick={() => onPick?.(g.key)}
                // Undefined rather than false when the caller has not said these are
                // toggles: announcing "not pressed" on a button that never presses is
                // its own small lie.
                aria-pressed={activeKeys ? g.on : undefined}
                title={g.on ? `Clear this filter — ${g.label}` : `${g.label}: ${g.num} of ${g.den}`}
                className={cn(TAP_MD, 'grid justify-items-center gap-1 rounded border p-1 text-center hover:bg-gray-50',
                  g.on ? 'border-blue-600 bg-blue-50' : 'border-transparent')}>{body}</button>
        })}
      </div>
    </ChartCard>
  )
}
