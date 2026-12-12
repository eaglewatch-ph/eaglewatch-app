// app/(showcase)/dashboard/admin/showcase/StatusFilter.tsx
'use client'

// Detachment-status filter for the showcase map. Operational / Single-post /
// Terminated are independently toggleable (combinable); "All" selects every
// status at once and reads as active only when all three are on. Each chip
// shows its live count (mirrors the ops-map "112 operational · 192 single-post"
// strip). Purely a map-display filter — it does not touch the headline stats
// or the company rail.

import * as React from 'react'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export type ShowcaseStatusKey = 'operational' | 'single_post' | 'terminated'

export const STATUS_ORDER: ShowcaseStatusKey[] = ['operational', 'single_post', 'terminated']
export const STATUS_LABEL: Record<ShowcaseStatusKey, string> = {
  operational: 'Operational',
  single_post: 'Single-post',
  terminated: 'Terminated',
}

export function chromeChipStyle(theme: ShowcaseTheme, active: boolean): React.CSSProperties {
  return {
    background: theme.chrome.panel,
    border: `1px solid ${active ? theme.chrome.accent : theme.chrome.panelBorder}`,
    color: active ? theme.chrome.text : theme.chrome.textMuted,
    boxShadow: active ? `0 0 0 1px ${theme.chrome.accent} inset` : undefined,
  }
}

export const CHROME_CHIP_CLASS =
  // The chrome chip is this section's most-repeated control — 9 elements across
  // 4 files, and one of them (ShowcaseApp.tsx's "N sites under signal" badge) is
  // a non-interactive <span> that has to stay the same height as the buttons
  // beside it. `inline-flex items-center` is here for that badge: a <span> is a
  // non-replaced inline box, so min-height alone would leave it 24px in a row of
  // 44px buttons. A <button> does not need it (the UA centres button content) —
  // measured in e2e/tap-targets/showcase-shape-probe.mjs, case `chip`.
  // 🚨 The two files that IMPORT this const repeat TAP_ALWAYS at the call site
  // on purpose: scripts/check-shell-tap-targets.mjs resolves class constants
  // FILE-LOCALLY, so a tag in TroubleChips.tsx or ShowcaseApp.tsx reads as bare
  // however this string is written. tailwind-merge collapses the duplicate.
  `inline-flex items-center rounded-full px-3 py-1 text-[11px] font-medium backdrop-blur-md transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${TAP_ALWAYS}`

type Props = {
  selected: Set<ShowcaseStatusKey>
  counts: Record<ShowcaseStatusKey, number>
  onToggle: (k: ShowcaseStatusKey) => void
  onAll: () => void
  theme: ShowcaseTheme
}

export default function StatusFilter({ selected, counts, onToggle, onAll, theme }: Props) {
  const allOn = STATUS_ORDER.every((k) => selected.has(k))

  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter sites by status">
      <button type="button" onClick={onAll} aria-pressed={allOn} className={CHROME_CHIP_CLASS} style={chromeChipStyle(theme, allOn)}>
        All
      </button>
      {STATUS_ORDER.map((k) => {
        const active = selected.has(k)
        return (
          <button
            key={k}
            type="button"
            onClick={() => onToggle(k)}
            aria-pressed={active}
            className={CHROME_CHIP_CLASS}
            style={chromeChipStyle(theme, active)}
          >
            {STATUS_LABEL[k]}{' '}
            <span className="tabular-nums opacity-70">{counts[k].toLocaleString()}</span>
          </button>
        )
      })}
    </div>
  )
}
