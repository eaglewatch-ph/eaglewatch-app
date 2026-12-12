// app/(showcase)/dashboard/admin/showcase/StatChips.tsx
'use client'

// Animated count-up stat chips (spec §7 D1). Values are computed server-side
// with the SAME definitions as the admin dashboard (see load.ts) — this
// component only animates the presentation. No count-up under
// prefers-reduced-motion (value snaps immediately).

import * as React from 'react'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import type { ShowcaseStats } from './load'

function useCountUp(target: number, durationMs = 1600): number {
  const [value, setValue] = React.useState(0)
  React.useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setValue(target)
      return
    }
    let raf = 0
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs)
      const eased = 1 - Math.pow(1 - t, 3) // ease-out cubic
      setValue(Math.round(target * eased))
      if (t < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [target, durationMs])
  return value
}

function Chip({ label, value, theme }: { label: string; value: number; theme: ShowcaseTheme }) {
  const v = useCountUp(value)
  return (
    <div
      className="rounded-2xl border px-3.5 py-2.5 backdrop-blur-md sm:px-5 sm:py-3"
      style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
    >
      <div className="text-2xl font-bold leading-none tabular-nums sm:text-3xl" style={{ color: theme.chrome.accent }}>
        {v.toLocaleString()}
      </div>
      <div className="mt-1 text-[11px] font-medium uppercase tracking-[0.18em]" style={{ color: theme.chrome.textMuted }}>
        {label}
      </div>
    </div>
  )
}

export default function StatChips({ stats, theme }: { stats: ShowcaseStats; theme: ShowcaseTheme }) {
  return (
    <div className="flex flex-wrap gap-2 sm:gap-3">
      <Chip label="Active sites" value={stats.sites} theme={theme} />
      <Chip label="Guards on duty" value={stats.guardsOnDuty} theme={theme} />
      <Chip label="Clients" value={stats.clients} theme={theme} />
    </div>
  )
}
