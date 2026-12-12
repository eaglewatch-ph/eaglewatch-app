// app/(showcase)/dashboard/admin/showcase/ThemeSwitcher.tsx
'use client'

// Theme-switcher pill (spec §7 D2): one segment per skin, keyboard 1/2/3.
// Renders with the ACTIVE theme's chrome so it restyles itself on switch.

import * as React from 'react'
import { SHOWCASE_THEMES, THEME_ORDER, type ShowcaseTheme, type ShowcaseThemeKey } from '@/lib/showcase/theme'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type Props = {
  active: ShowcaseThemeKey
  onSelect: (k: ShowcaseThemeKey) => void
  theme: ShowcaseTheme
}

export default function ThemeSwitcher({ active, onSelect, theme }: Props) {
  return (
    <div
      className="flex items-center gap-0.5 rounded-xl border p-1 backdrop-blur-md"
      role="group"
      aria-label="Showcase theme"
      style={{ background: theme.chrome.panel, borderColor: theme.chrome.panelBorder }}
    >
      {THEME_ORDER.map((k, i) => {
        const t = SHOWCASE_THEMES[k]
        const isActive = k === active
        return (
          <button
            key={k}
            type="button"
            aria-pressed={isActive}
            onClick={() => onSelect(k)}
            title={`${t.label} (${i + 1})`}
            className={cn(TAP_ALWAYS, 'rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400')}
            style={{
              background: isActive ? theme.chrome.accent : 'transparent',
              color: isActive ? theme.chrome.bg : theme.chrome.textMuted,
            }}
          >
            {t.shortLabel}
          </button>
        )
      })}
    </div>
  )
}
