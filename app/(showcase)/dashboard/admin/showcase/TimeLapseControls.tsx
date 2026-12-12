// app/(showcase)/dashboard/admin/showcase/TimeLapseControls.tsx
'use client'

// Growth time-lapse controls (spec §7 D2): play/pause + month scrubber +
// live site count + the honesty note while start dates are unbackfilled.

import * as React from 'react'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { fmtMonth } from '@/lib/showcase/timelapse'
import type { ShowcaseTheme } from '@/lib/showcase/theme'

type Props = {
  steps: string[]
  index: number
  playing: boolean
  visibleCount: number
  completeness: { withRealStart: number; total: number }
  onIndexChange: (i: number) => void
  onTogglePlay: () => void
  onExit: () => void
  theme: ShowcaseTheme
}

export default function TimeLapseControls({
  steps, index, playing, visibleCount, completeness,
  onIndexChange, onTogglePlay, onExit, theme,
}: Props) {
  const step = steps[index]
  return (
    <div
      className="pointer-events-auto w-full max-w-xl rounded-2xl border p-4 backdrop-blur-md"
      style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
    >
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onTogglePlay}
          aria-label={playing ? 'Pause time-lapse' : 'Play time-lapse'}
          className={cn(TAP_ICON_ALWAYS, 'flex h-9 w-9 shrink-0 items-center justify-center rounded-full border text-sm transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400')}
          style={{ borderColor: theme.chrome.panelBorder, color: theme.chrome.accent }}
        >
          {playing ? '⏸' : '▶'}
        </button>
        <div className="min-w-[88px] text-lg font-bold tabular-nums" style={{ color: theme.chrome.accent }}>
          {step ? fmtMonth(step) : '—'}
        </div>
        <input
          type="range"
          min={0}
          max={Math.max(0, steps.length - 1)}
          value={index}
          onChange={(e) => onIndexChange(Number(e.target.value))}
          aria-label="Timeline month"
          aria-valuetext={step ? fmtMonth(step) : 'No date'}
          className={cn(TAP_ALWAYS, 'min-w-0 flex-1')}
          style={{ accentColor: theme.chrome.accent }}
        />
        <div className="shrink-0 text-xs tabular-nums" style={{ color: theme.chrome.textMuted }}>
          {visibleCount.toLocaleString()} sites
        </div>
        <button
          type="button"
          onClick={onExit}
          aria-label="Exit time-lapse"
          className={cn(TAP_ICON_ALWAYS, '-m-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-lg leading-none transition-opacity hover:opacity-70')}
          style={{ color: theme.chrome.textMuted }}
        >
          ×
        </button>
      </div>
      {completeness.withRealStart < completeness.total && (
        <div className="mt-2 text-[10px] uppercase tracking-[0.15em]" style={{ color: theme.chrome.textMuted }}>
          {completeness.withRealStart.toLocaleString()} of {completeness.total.toLocaleString()} sites have
          recorded start dates — the rest are approximated from billing/creation dates
        </div>
      )}
    </div>
  )
}
