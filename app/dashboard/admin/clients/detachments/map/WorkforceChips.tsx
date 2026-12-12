// app/dashboard/admin/clients/detachments/map/WorkforceChips.tsx
'use client'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { WORKFORCE_BUCKETS, BUCKET_META } from '@/lib/map-lenses/buckets'
import type { WorkforceBucket, WorkforceCounts } from '@/lib/map-lenses/types'
import { useToday } from '@/lib/datetime/today-context'

const MIN_DATE = '2026-04-26' // guard_movement_reports history begins here

export type WorkforceChipsProps = {
  totals: WorkforceCounts
  selected: Set<WorkforceBucket>
  onToggle: (b: WorkforceBucket) => void
  onPreset: (p: 'deployment' | 'discipline') => void
  onSelectAll: () => void
  onSelectNone: () => void
  plotted: number
  total: number
  legacyPermOutCount: number
  mode: 'live' | 'range'
  start: string
  end: string
  onModeChange: (m: 'live' | 'range') => void
  onRangeChange: (start: string, end: string) => void
  // E4: perm-out recency window
  permWindowDays: number
  onPermWindowChange: (d: number) => void
  // E6: borrowed-at-host toggle
  borrowedAtHost: boolean
  onBorrowedAtHostChange: (b: boolean) => void
  // E5: stale RTB highlight
  staleRtbTotal: number
  staleFocus: boolean
  onStaleToggle: () => void
  // E7: period-over-period delta (range mode only)
  delta?: WorkforceCounts
  // F2: CSV export
  onExport: () => void
  exporting: boolean
}

// Workforce bucket chips. Each chip shows the bucket total; toggling it focuses
// that bucket (the view badges per-site counts + fades zero sites). Presets set
// the focus set in one click. A Today/Range toggle switches between the live
// head-count and the historical entered-bucket EVENT counts over a date range
// (counts then mean "guards who entered each bucket" — correction #9). The legacy
// footnote (live only) surfaces separated guards with no plottable last site.
export function WorkforceChips({
  totals, selected, onToggle, onPreset, onSelectAll, onSelectNone, plotted, total,
  legacyPermOutCount, mode, start, end, onModeChange, onRangeChange,
  permWindowDays, onPermWindowChange, borrowedAtHost, onBorrowedAtHostChange,
  staleRtbTotal, staleFocus, onStaleToggle,
  delta, onExport, exporting,
}: WorkforceChipsProps) {
  const today = useToday() // server-computed PHT day (render-time read)
  const isRange = mode === 'range'
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {WORKFORCE_BUCKETS.map((b) => {
          const on = selected.has(b)
          const d = isRange && delta ? delta[b] : null
          return (
            <button
              key={b} type="button" aria-pressed={on} onClick={() => onToggle(b)}
              className={cn(TAP_MD, `inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-sm border transition-colors ${on ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'}`)}
              title={`Toggle ${BUCKET_META[b].label}`}
            >
              <span aria-hidden="true" style={{ color: on ? '#fff' : BUCKET_META[b].color }}>●</span>
              <span>
                <strong>{totals[b]}</strong> {isRange ? 'entered ' : ''}{BUCKET_META[b].short}
                {d !== null && d !== 0 && (
                  <span className={`text-[10px] ml-1 ${d > 0 ? 'text-green-600' : 'text-red-600'}`}>
                    {d > 0 ? `▲${d}` : `▼${Math.abs(d)}`}
                  </span>
                )}
              </span>
            </button>
          )
        })}
        <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
        <button type="button" onClick={() => onPreset('deployment')} className={cn(TAP_MD, 'text-sm text-gray-600 underline hover:text-gray-900')}>Deployment view</button>
        <button type="button" onClick={() => onPreset('discipline')} className={cn(TAP_MD, 'text-sm text-gray-600 underline hover:text-gray-900')}>Discipline view</button>
        <button type="button" onClick={onSelectAll} className={cn(TAP_MD, 'text-sm text-gray-600 underline hover:text-gray-900')}>All</button>
        <button type="button" onClick={onSelectNone} className={cn(TAP_MD, 'text-sm text-gray-600 underline hover:text-gray-900')}>None</button>
        <span className="text-gray-300 hidden sm:inline" aria-hidden="true">·</span>
        {/* Today / historical Range toggle */}
        <div role="group" aria-label="Time range" className="inline-flex rounded-md border border-gray-300 overflow-hidden">
          <button type="button" aria-pressed={!isRange} onClick={() => onModeChange('live')} className={cn(TAP_MD, `px-2 py-1 text-xs font-medium ${!isRange ? 'bg-gray-900 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`)}>Today</button>
          <button type="button" aria-pressed={isRange} onClick={() => onModeChange('range')} className={cn(TAP_MD, `px-2 py-1 text-xs font-medium border-l border-gray-300 ${isRange ? 'bg-gray-900 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`)}>Range</button>
        </div>
        {/* F2: Export CSV */}
        <button
          type="button"
          onClick={onExport}
          disabled={exporting}
          aria-busy={exporting}
          className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60')}
        >
          {exporting ? 'Exporting…' : 'Export CSV'}
        </button>
        {/* E5: Stale-RTB focus chip (live mode only) */}
        {!isRange && staleRtbTotal > 0 && (
          <button
            type="button" aria-pressed={staleFocus} onClick={onStaleToggle}
            className={cn(TAP_MD, `inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs border transition-colors ${staleFocus ? 'border-red-600 bg-red-600 text-white' : 'border-red-300 bg-red-50 text-red-700 hover:bg-red-100'}`)}
            title="Focus sites with stale RTB guards (>30 days on post for discipline)"
          >
            <span aria-hidden="true">⚠</span>
            {staleRtbTotal} stale RTB (&gt;30d)
          </button>
        )}
      </div>

      {/* E4 + E6: live-mode secondary controls (perm-out window + borrowed-at-host) */}
      {!isRange && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-gray-600">
          <label className="flex items-center gap-1">
            <span>Perm-out window</span>
            <select
              value={permWindowDays}
              onChange={(e) => onPermWindowChange(Number(e.target.value))}
              aria-label="Perm-out recency window"
              className={cn(TAP_SELECT_MD, 'rounded border border-gray-300 px-1.5 py-0.5 text-base md:text-xs')}
            >
              <option value={90}>90 days</option>
              <option value={180}>180 days</option>
              <option value={365}>365 days</option>
            </select>
          </label>
          <label className={cn(TAP_MD, 'flex items-center gap-1 cursor-pointer select-none')}>
            {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
            <input
              type="checkbox"
              checked={borrowedAtHost}
              onChange={(e) => onBorrowedAtHostChange(e.target.checked)}
              className="rounded border-gray-300"
            />
            <span>Show borrowed at host</span>
          </label>
        </div>
      )}

      {total > 0 && (
        <p className="text-xs text-gray-400">{plotted} of {total} sites plotted</p>
      )}

      {isRange && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
          <label className="flex items-center gap-1">
            From
            <input
              type="date" value={start} min={MIN_DATE} max={today}
              onChange={(e) => onRangeChange(e.target.value, end)}
              className={cn(TAP_MD, 'rounded border border-gray-300 px-1.5 py-0.5')}
              aria-label="Range start date"
            />
          </label>
          <label className="flex items-center gap-1">
            to
            <input
              type="date" value={end} min={MIN_DATE} max={today}
              onChange={(e) => onRangeChange(start, e.target.value)}
              className={cn(TAP_MD, 'rounded border border-gray-300 px-1.5 py-0.5')}
              aria-label="Range end date"
            />
          </label>
          <span className="text-gray-400">Counts = guards who <em>entered</em> each bucket in this range.</span>
        </div>
      )}

      {!isRange && legacyPermOutCount > 0 && (
        <p className="text-xs text-gray-500">
          <strong>{legacyPermOutCount.toLocaleString('en-PH')}</strong> separated guards have no last-site on record (pre-movement-system) — not plotted.
        </p>
      )}
    </div>
  )
}
