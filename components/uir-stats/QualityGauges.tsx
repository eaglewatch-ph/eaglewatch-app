'use client'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtInt, fmtPct, sentenceCase } from '@/lib/uir-stats/format'
import type { UirStatsParams } from '@/lib/uir-stats/params'
import type { UirStatsTargets } from '@/lib/uir-stats/targets'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'

type Gauge = { key: 'agency' | 'photos' | 'gps' | 'within2h'; label: string; n: number; den: number; sub: string; tone: 'ok' | 'warn' | 'plain'; filter?: Partial<UirStatsParams> }

function Ring({ share, tone }: { share: number; tone: Gauge['tone'] }) {
  const r = 22, c = 2 * Math.PI * r, dash = Math.max(0, Math.min(1, share)) * c
  const color = tone === 'ok' ? '#047857' : tone === 'warn' ? '#b45309' : '#2563eb'
  return (
    <svg viewBox="0 0 56 56" width="56" height="56" aria-hidden="true" className="shrink-0">
      <circle cx="28" cy="28" r={r} fill="none" stroke="#e5e7eb" strokeWidth="7" />
      <circle cx="28" cy="28" r={r} fill="none" stroke={color} strokeWidth="7" strokeLinecap="round" strokeDasharray={`${dash.toFixed(1)} ${c.toFixed(1)}`} transform="rotate(-90 28 28)" />
    </svg>
  )
}

/** `targets` is the LIVE admin-edited set (app_settings), threaded from the page.
 *  Reading a local constant here is how this card and TargetsCard came to quote two
 *  different photo targets on the same screen after an admin edited it. */
type Props = { result: UirStatsResult; params: UirStatsParams; targets: UirStatsTargets; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onChange: (patch: Partial<UirStatsParams>) => void }

export function QualityGauges({ result, params, targets, showTable, onToggleTable, onViewAll, onChange }: Props) {
  const q = result.quality
  const rbShare = q.red_blue ? q.red_blue_agency / q.red_blue : null
  const gauges: Gauge[] = [
    { key: 'agency', label: 'Agency notified', n: q.agency_notified, den: q.total, sub: `Red+Blue: ${fmtPct(q.red_blue_agency, q.red_blue)} · target ${Math.round(targets.agencyNotifiedRb * 100)} %`, tone: rbShare !== null && rbShare < targets.agencyNotifiedRb ? 'warn' : 'ok', filter: { agency: params.agency === true ? null : true } },
    { key: 'photos', label: 'With photos', n: q.with_photo, den: q.total, sub: `${fmtInt(q.with_photo)} UIRs · target ${Math.round(targets.photoRate * 100)} %`, tone: q.total && q.with_photo / q.total < targets.photoRate ? 'warn' : 'ok', filter: { photos: params.photos === true ? null : true } },
    { key: 'gps', label: 'GPS captured', n: q.with_gps, den: q.total, sub: `${fmtInt(q.with_gps)} UIRs`, tone: 'plain', filter: { gps: params.gps === true ? null : true } },
    { key: 'within2h', label: 'Filed within 2 h', n: q.filed_within_2h, den: q.total, sub: 'of incident time', tone: 'plain' },
  ]
  const table: ChartTable = { columns: ['Flag', 'UIRs', 'Share'], rows: gauges.map((g) => [g.label, g.n, fmtPct(g.n, g.den)]) }
  const active = (g: Gauge) => (g.key === 'agency' && params.agency === true) || (g.key === 'photos' && params.photos === true) || (g.key === 'gps' && params.gps === true)
  return (
    <ChartCard id="quality" title="Report quality flags" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={q.total ? 'ready' : 'empty'}
      hint={<span>each gauge is also a filter</span>}
      summary={gauges.map((g) => `${g.label} ${fmtPct(g.n, g.den)}`).join(', ') + '.'}>
      <div className="grid grid-cols-2 gap-3">
        {gauges.map((g) => {
          const body = (
            <>
              <Ring share={g.den ? g.n / g.den : 0} tone={g.tone} />
              <span className="min-w-0 text-left">
                <span className={cn('block text-lg font-semibold leading-tight tabular-nums', g.tone === 'warn' && 'text-amber-700')}>{fmtPct(g.n, g.den)}</span>
                <span className="block text-[12px] font-medium text-gray-800">{g.label}</span>
                <span className="block text-[11px] text-gray-500">{g.sub}</span>
              </span>
            </>
          )
          return g.filter
            ? <button key={g.key} type="button" aria-pressed={active(g)} onClick={() => onChange(g.filter!)} title={active(g) ? 'Clear this filter' : `Filter the page to ${sentenceCase(g.label)}`}
                className={cn(TAP_MD, 'flex items-center gap-2.5 rounded-md border px-2 py-1.5 hover:bg-gray-50', active(g) && 'border-blue-600 bg-blue-50')}>{body}</button>
            : <div key={g.key} className="flex items-center gap-2.5 rounded-md border border-dashed px-2 py-1.5" title="Not a filter — derived from the two timestamps">{body}</div>
        })}
      </div>
    </ChartCard>
  )
}
