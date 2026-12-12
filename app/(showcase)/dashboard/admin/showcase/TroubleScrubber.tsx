'use client'

import * as React from 'react'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS, TAP_ICON_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import type { TroubleMode, TroubleStepUnit } from '@/lib/trouble/types'

function fmtStep(key: string, unit: TroubleStepUnit): string {
  if (unit === 'month') {
    const [y, m] = key.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-PH', { timeZone: 'Asia/Manila', month: 'short', year: 'numeric' })
  }
  // week start date string
  const d = new Date(key + 'T12:00:00Z')
  return 'Week of ' + d.toLocaleString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })
}

type Props = {
  steps: string[]
  index: number
  unit: TroubleStepUnit
  mode: TroubleMode
  playing: boolean
  eventCount: number
  siteCount: number
  unmappedCount: number
  onIndexChange: (i: number) => void
  onTogglePlay: () => void
  onModeChange: (m: TroubleMode) => void
  onUnitChange: (u: TroubleStepUnit) => void
  onExit: () => void
  onExportCsv: () => void
  theme: ShowcaseTheme
}

export default function TroubleScrubber(props: Props) {
  const { steps, index, unit, mode, playing, eventCount, siteCount, unmappedCount, theme } = props
  const step = steps[index] ?? steps[steps.length - 1] ?? ''
  const panel: React.CSSProperties = { background: theme.chrome.panel, border: `1px solid ${theme.chrome.panelBorder}`, color: theme.chrome.text }
  const seg = (on: boolean): React.CSSProperties => ({ background: on ? theme.chrome.accent : 'transparent', color: on ? theme.chrome.bg : theme.chrome.textMuted })

  return (
    <div className="pointer-events-auto w-full max-w-3xl rounded-2xl px-4 py-3 backdrop-blur-md shadow-2xl" style={panel}>
      <div className="flex flex-wrap items-center gap-3">
        {/* mode toggle */}
        <div className="flex overflow-hidden rounded-lg border text-xs font-medium" style={{ borderColor: theme.chrome.panelBorder }}>
          <button type="button" className={cn(TAP_ALWAYS, 'px-3 py-1')} style={seg(mode === 'window')} onClick={() => props.onModeChange('window')}>Window</button>
          <button type="button" className={cn(TAP_ALWAYS, 'px-3 py-1')} style={seg(mode === 'cumulative')} onClick={() => props.onModeChange('cumulative')}>Cumulative</button>
        </div>
        {/* play */}
        <button type="button" onClick={props.onTogglePlay} aria-label={playing ? 'Pause' : 'Play'}
          className={cn(TAP_ICON_ALWAYS, 'flex h-9 w-9 items-center justify-center rounded-full text-sm')} style={{ background: theme.chrome.accent, color: theme.chrome.bg }}>
          {playing ? '⏸' : '▶'}
        </button>
        <span className="text-sm font-semibold tabular-nums">{fmtStep(step, unit)}</span>
        <span className="text-xs" style={{ color: theme.chrome.textMuted }}>· {eventCount.toLocaleString()} events at {siteCount.toLocaleString()} sites</span>
        {/* unit + actions pushed right */}
        <div className="ml-auto flex items-center gap-2">
          <select aria-label="Window size" value={unit} onChange={(e) => props.onUnitChange(e.target.value as TroubleStepUnit)}
            className={cn(TAP_SELECT_ALWAYS, 'rounded-md border bg-transparent px-2 py-1 text-xs')} style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}>
            <option value="month">Monthly</option>
            <option value="week">Weekly</option>
          </select>
          <button type="button" onClick={props.onExportCsv} className={cn(TAP_ALWAYS, 'rounded-md border px-2 py-1 text-xs')} style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.text }}>CSV</button>
          <button type="button" onClick={props.onExit} className={cn(TAP_ICON_ALWAYS, 'rounded-md border px-2 py-1 text-xs')} style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.textMuted }}>✕</button>
        </div>
      </div>
      {/* slider */}
      <input
        type="range" min={0} max={Math.max(0, steps.length - 1)} value={index}
        onChange={(e) => props.onIndexChange(Number(e.target.value))}
        aria-label="Timeline" aria-valuetext={fmtStep(step, unit)}
        className={cn(TAP_ALWAYS, 'mt-3 w-full accent-current [&::-webkit-slider-thumb]:h-5 [&::-webkit-slider-thumb]:w-5')}
        style={{ color: theme.chrome.accent }}
      />
      <div className="mt-1 flex justify-between text-[10px]" style={{ color: theme.chrome.textMuted }}>
        <span>{steps[0] ? fmtStep(steps[0], unit) : ''}</span>
        <span>
          {unmappedCount > 0 ? `${unmappedCount.toLocaleString()} at unmapped sites · ` : ''}engine grows as logs fill
        </span>
        <span>{steps[steps.length - 1] ? fmtStep(steps[steps.length - 1], unit) : ''}</span>
      </div>
    </div>
  )
}
