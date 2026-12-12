'use client'
import { useMemo } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { fmtInt, fmtPct } from '@/lib/uir-stats/format'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { RiskSwatch } from './TypeMatrix'

const SHOWN = 10
type Props = { result: UirStatsResult; showTable: boolean; onToggleTable: (id: string) => void; onViewAll?: (id: string) => void; onDrill?: (card: string, drill: { key: 'type' | 'ctrl'; value: string }[]) => void }

export function ControllableCard({ result, showTable, onToggleTable, onViewAll, onDrill }: Props) {
  const { guard, store, unknown, rows, table, max } = useMemo(() => {
    const all = result.controllable_by_type
    const guard = all.reduce((a, t) => a + t.guard, 0), store = all.reduce((a, t) => a + t.store, 0), unknown = all.reduce((a, t) => a + t.unknown, 0)
    const rows = all.filter((t) => t.guard + t.store > 0).slice(0, SHOWN)
    const max = Math.max(1, ...rows.map((t) => Math.max(t.guard, t.store)))
    const table: ChartTable = { columns: ['Incident type', "Guard's side", "Store's side", 'Not flagged', 'Store share'], rows: all.map((t) => [t.type ?? 'No type', t.guard, t.store, t.unknown, fmtPct(t.store, t.guard + t.store)]) }
    return { guard, store, unknown, rows, table, max }
  }, [result])
  const known = guard + store
  // "No UIR carries the flag" is NOT "no UIRs" — every type is still in the
  // table twin with its `unknown` count, and ChartCard renders the twin only in
  // the 'ready' state, so keying `empty` off `known` both said the wrong thing
  // and hid a populated table behind "Show as table".
  const anyTypes = result.controllable_by_type.length > 0
  return (
    <ChartCard id="controllable" title="Store's side vs guard's side" tag="client" table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={anyTypes ? 'ready' : 'empty'}
      hint={<span>guard-controllable flag, self-reported by the filing guard</span>}
      summary={known
        ? `${fmtPct(store, known)} of flagged UIRs are the store's side to fix; ${fmtInt(unknown)} carry no flag.`
        : `No UIR in this view carries the guard-controllable flag; all ${fmtInt(unknown)} are unflagged.`}>
      {!known && <p className="text-sm text-gray-500">No UIR in this view carries the guard-controllable flag — all {fmtInt(unknown)} are unflagged, so there is no split to draw. The types are still listed below.</p>}
      {/* h-11 below md so the two segments (buttons) are un-clipped tap targets; the compact 18px bar returns at md.
          No role="img" on the row itself: it would present both segments as one atomic
          image and swallow their name and role. A segment's only visible text is its
          percentage, blank below 12% ({n / known >= 0.12 ? ... : ''}), so each segment
          now carries its own aria-label. */}
      {known > 0 && <div className="flex h-11 overflow-hidden rounded-md md:h-[18px]">
        {(['1', '0'] as const).map((v) => {
          const n = v === '1' ? guard : store
          if (!n) return null
          return (
            <button key={v} type="button" title={`${v === '1' ? "Guard's side" : "Store's side"} ${fmtInt(n)}`}
              aria-label={v === '1' ? `Guard controllable, ${fmtInt(n)} incidents` : `Store's side, ${fmtInt(n)} incidents`}
              style={{ flex: n, background: v === '1' ? '#2563eb' : '#c2410c' }}
              onClick={() => onDrill?.('controllable', [{ key: 'ctrl', value: v }])}
              className={cn(TAP_MD, 'flex min-w-[2px] items-center justify-center text-[11px] font-bold text-white')}>
              {n / known >= 0.12 ? fmtPct(n, known) : ''}
            </button>
          )
        })}
      </div>}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-700">
        {known > 0 && <>
          <span className="inline-flex items-center gap-1.5"><i className="inline-block h-2.5 w-2.5 rounded-sm bg-blue-600" />Guard&apos;s side <b>{fmtPct(guard, known)}</b></span>
          <span className="inline-flex items-center gap-1.5"><i className="inline-block h-2.5 w-2.5 rounded-sm bg-orange-700" />Store / third party <b>{fmtPct(store, known)}</b></span>
        </>}
        {unknown > 0 && <span className="text-gray-500">{fmtInt(unknown)} not flagged</span>}
      </div>
      {/* Diverging bars: store's side grows LEFT from the centre line, guard's side RIGHT. */}
      {rows.length > 0 && <div className="grid grid-cols-1 gap-1">
        <div className="grid grid-cols-[minmax(0,150px)_1fr_1fr] gap-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500"><span /><span className="text-right">Store&apos;s side</span><span>Guard&apos;s side</span></div>
        {rows.map((t) => (
          <div key={t.type ?? 'null'} className="grid grid-cols-[minmax(0,150px)_1fr_1fr] items-center gap-2 text-[13px]">
            {onDrill && t.type !== null
              ? <button type="button" onClick={() => onDrill('controllable', [{ key: 'type', value: t.type as string }])} className={cn(TAP_MD, 'truncate rounded text-left text-blue-700 hover:underline')}><RiskSwatch risk={t.risk} /> <span className="ml-1">{t.type}</span></button>
              : <span className="truncate"><RiskSwatch risk={t.risk} /> <span className="ml-1">{t.type ?? 'No type'}</span></span>}
            <span className="flex h-[10px] justify-end overflow-hidden rounded-l bg-gray-100" aria-hidden="true"><i className="block h-full rounded-l bg-orange-700" style={{ width: `${(t.store / max) * 100}%` }} /></span>
            <span className="flex h-[10px] overflow-hidden rounded-r bg-gray-100" aria-hidden="true"><i className="block h-full rounded-r bg-blue-600" style={{ width: `${(t.guard / max) * 100}%` }} /></span>
            <span className="sr-only">{t.type ?? 'No type'}: store {t.store}, guard {t.guard}</span>
          </div>
        ))}
      </div>}
    </ChartCard>
  )
}
