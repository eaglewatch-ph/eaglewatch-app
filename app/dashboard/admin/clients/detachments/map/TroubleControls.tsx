'use client'
// Ops-map trouble lens controls. Styled to match HeatControls / HeatTopSites
// (plain Tailwind, no showcase theme tokens).
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import {
  CATEGORY_LABELS, CATEGORY_COLORS,
  type TroubleAccess, type TroubleCategory, type TroubleMode, type TroubleStepUnit,
} from '@/lib/trouble/types'
import { troubleCsvRows } from '@/lib/trouble/export'
import { escapeCsvCell } from '@/lib/csv'
import { permittedCategories } from '@/lib/trouble/aggregate'
import type { TroubleSite } from '@/lib/trouble/types'
import { addDaysPHT } from '@/lib/datetime/pht'

// ─── AWOL trio display grouping ─────────────────────────────────────────────
const AWOL_CATS: TroubleCategory[] = ['awol_unverified', 'awol', 'awol_notice_sent']

// ─── Step label formatter (human-readable step key) ─────────────────────────
function fmtStepLabel(stepKey: string, unit: TroubleStepUnit): string {
  if (!stepKey) return '—'
  if (unit === 'month') {
    // 'YYYY-MM' → 'Month YYYY'
    const [y, m] = stepKey.split('-')
    const date = new Date(Date.UTC(Number(y), Number(m) - 1, 1))
    return date.toLocaleString('en-PH', { month: 'short', year: 'numeric', timeZone: 'UTC' })
  }
  // week: 'YYYY-MM-DD' → 'MMM D–D'
  const d0 = new Date(stepKey + 'T12:00:00Z')
  const d6 = new Date(addDaysPHT(stepKey, 6) + 'T12:00:00Z')
  const s = d0.toLocaleString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  const e = d6.toLocaleString('en-PH', { day: 'numeric', timeZone: 'UTC' })
  return `${s}–${e}`
}

export function TroubleControls({
  access, troubleCats, onToggleCat, onSelectAll, onSelectNone,
  troubleMode, onMode,
  troubleUnit, onUnit,
  troubleSteps, troubleStep, onStep,
  troublePlaying, onPlayToggle,
  troubleWeighted, onWeightedToggle,
  troubleResolved, onResolvedToggle,
  troubleCounts,
  windowEventCount, siteCount, unmappedCount,
  sites,
}: {
  access: TroubleAccess
  troubleCats: Set<TroubleCategory>
  onToggleCat: (c: TroubleCategory) => void
  onSelectAll: () => void
  onSelectNone: () => void
  troubleMode: TroubleMode
  onMode: (m: TroubleMode) => void
  troubleUnit: TroubleStepUnit
  onUnit: (u: TroubleStepUnit) => void
  troubleSteps: string[]
  troubleStep: number
  onStep: (i: number) => void
  troublePlaying: boolean
  onPlayToggle: () => void
  troubleWeighted: boolean
  onWeightedToggle: () => void
  troubleResolved: 'all' | 'unresolved'
  onResolvedToggle: () => void
  troubleCounts: Record<TroubleCategory, number>
  windowEventCount: number
  siteCount: number
  unmappedCount: number
  /** All sites in the current window (for CSV export — all, not just top 8). */
  sites: TroubleSite[]
}) {
  const permitted = permittedCategories(access)
  const stepKey = troubleSteps[troubleStep] ?? ''
  const isLastStep = troubleStep >= troubleSteps.length - 1

  // Group permitted categories: non-AWOL first, AWOL trio grouped together.
  const nonAwol = permitted.filter((c) => !AWOL_CATS.includes(c))
  const awol    = permitted.filter((c) => AWOL_CATS.includes(c))

  const onExportCsv = () => {
    const rows = troubleCsvRows(sites)
    const csv = rows
      .map((r) => r.map(escapeCsvCell).join(','))
      .join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'trouble-sites.csv'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-2 text-xs">
      {/* Category chips */}
      <div className="space-y-1">
        {/* All / None */}
        <div className="flex items-center gap-1 flex-wrap">
          <button
            type="button"
            onClick={onSelectAll}
            className={cn(TAP_MD, 'rounded border border-gray-300 bg-white px-2 py-0.5 font-medium text-gray-600 hover:bg-gray-50')}
          >All</button>
          <button
            type="button"
            onClick={onSelectNone}
            className={cn(TAP_MD, 'rounded border border-gray-300 bg-white px-2 py-0.5 font-medium text-gray-600 hover:bg-gray-50')}
          >None</button>
        </div>
        {/* Non-AWOL chips */}
        {nonAwol.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {nonAwol.map((cat) => {
              const on = troubleCats.has(cat)
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => onToggleCat(cat)}
                  className={cn(TAP_MD, `inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition-colors ${on ? 'text-white' : 'bg-white text-gray-500 border-gray-300 hover:bg-gray-50'}`)}
                  style={on ? { background: CATEGORY_COLORS[cat], borderColor: CATEGORY_COLORS[cat] } : undefined}
                >
                  <span>{CATEGORY_LABELS[cat]}</span>
                  <span className="tabular-nums opacity-75">{troubleCounts[cat]}</span>
                </button>
              )
            })}
          </div>
        )}
        {/* AWOL trio group */}
        {awol.length > 0 && (
          <div className="flex flex-wrap gap-1 pl-2 border-l-2" style={{ borderColor: CATEGORY_COLORS['awol'] }}>
            {awol.map((cat) => {
              const on = troubleCats.has(cat)
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => onToggleCat(cat)}
                  className={cn(TAP_MD, `inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition-colors ${on ? 'text-white' : 'bg-white text-gray-500 border-gray-300 hover:bg-gray-50'}`)}
                  style={on ? { background: CATEGORY_COLORS[cat], borderColor: CATEGORY_COLORS[cat] } : undefined}
                >
                  <span>{CATEGORY_LABELS[cat]}</span>
                  <span className="tabular-nums opacity-75">{troubleCounts[cat]}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Mode + unit controls */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-md border border-gray-300 overflow-hidden" role="tablist" aria-label="Trouble accumulation mode">
          {(['window', 'cumulative'] as TroubleMode[]).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={troubleMode === m}
              onClick={() => onMode(m)}
              className={cn(TAP_MD, `px-2.5 py-1 font-medium ${troubleMode === m ? 'bg-blue-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`)}>
              {m === 'window' ? 'Window' : 'Cumulative'}
            </button>
          ))}
        </div>
        <label className="inline-flex items-center gap-1">
          <span className="text-gray-500">Unit</span>
          <select
            value={troubleUnit}
            onChange={(e) => onUnit(e.target.value as TroubleStepUnit)}
            className={cn(TAP_SELECT_MD, 'rounded-md border border-gray-300 px-2 py-1')}
          >
            <option value="week">Week</option>
            <option value="month">Month</option>
          </select>
        </label>
      </div>

      {/* Timeline scrubber */}
      {troubleSteps.length > 1 && (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onPlayToggle}
              className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded-md border border-gray-300 bg-white px-2 py-1 font-medium text-gray-700 hover:bg-gray-50')}
              aria-label={troublePlaying ? 'Pause playback' : 'Play scrubber'}
            >
              {troublePlaying ? '⏸' : '▶'}
            </button>
            <span className="font-medium text-gray-700 min-w-[80px]">
              {fmtStepLabel(stepKey, troubleUnit)}
            </span>
            {isLastStep && <span className="text-gray-400 italic">latest</span>}
          </div>
          <input
            type="range"
            min={0}
            max={Math.max(0, troubleSteps.length - 1)}
            step={1}
            value={troubleStep}
            onChange={(e) => onStep(Number(e.target.value))}
            aria-label="Timeline step"
            className={cn(TAP_MD, 'w-full accent-blue-600')}
          />
          <div className="flex justify-between text-gray-400">
            <span>{fmtStepLabel(troubleSteps[0] ?? '', troubleUnit)}</span>
            <span>{fmtStepLabel(troubleSteps[troubleSteps.length - 1] ?? '', troubleUnit)}</span>
          </div>
        </div>
      )}

      {/* Toggles */}
      <div className="flex flex-wrap items-center gap-3">
        <label className={cn(TAP_MD, 'inline-flex items-center gap-1.5 cursor-pointer select-none')}>
          {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input
            type="checkbox"
            checked={troubleWeighted}
            onChange={onWeightedToggle}
            className="rounded"
          />
          <span className="text-gray-600">Weighted</span>
        </label>
        <label className={cn(TAP_MD, 'inline-flex items-center gap-1.5 cursor-pointer select-none')}>
          {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input
            type="checkbox"
            checked={troubleResolved === 'unresolved'}
            onChange={onResolvedToggle}
            className="rounded"
          />
          <span className="text-gray-600">Unresolved critical only</span>
        </label>
      </div>

      {/* Footnote + CSV */}
      <div className="flex items-center justify-between gap-2 text-gray-400">
        <span>
          {windowEventCount} event{windowEventCount !== 1 ? 's' : ''} · {siteCount} site{siteCount !== 1 ? 's' : ''}{unmappedCount > 0 ? ` · ${unmappedCount} unmapped` : ''}
        </span>
        <button
          type="button"
          onClick={onExportCsv}
          disabled={sites.length === 0}
          className={cn(TAP_MD, 'underline text-gray-600 disabled:opacity-50')}
        >
          CSV
        </button>
      </div>
    </div>
  )
}
