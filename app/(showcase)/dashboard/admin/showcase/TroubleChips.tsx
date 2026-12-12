'use client'

import * as React from 'react'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import { chromeChipStyle, CHROME_CHIP_CLASS } from './StatusFilter'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import {
  TROUBLE_CATEGORIES, CATEGORY_LABELS, CATEGORY_COLORS, CATEGORY_SECTION,
  type TroubleCategory, type TroubleAccess,
} from '@/lib/trouble/types'

type Props = {
  selected: Set<TroubleCategory>
  counts: Record<TroubleCategory, number>
  access: TroubleAccess
  onToggle: (c: TroubleCategory) => void
  onAll: () => void
  onNone: () => void
  theme: ShowcaseTheme
}

export function permittedCategories(access: TroubleAccess): TroubleCategory[] {
  return TROUBLE_CATEGORIES.filter((c) => access[CATEGORY_SECTION[c]])
}

export default function TroubleChips({ selected, counts, access, onToggle, onAll, onNone, theme }: Props) {
  const cats = permittedCategories(access)
  const allOn = cats.every((c) => selected.has(c))
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter trouble by category">
      <button type="button" onClick={allOn ? onNone : onAll} aria-pressed={allOn} className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS)} style={chromeChipStyle(theme, allOn)}>
        {allOn ? 'None' : 'All'}
      </button>
      {cats.map((c, i) => {
        const active = selected.has(c)
        const startsAwolFamily = c === 'awol_unverified' && cats[i - 1] && !cats[i - 1].startsWith('awol')
        return (
          <React.Fragment key={c}>
            {startsAwolFamily && <span aria-hidden className="mx-0.5 h-4 w-px" style={{ background: theme.chrome.panelBorder }} />}
            <button
              type="button"
              onClick={() => onToggle(c)}
              aria-pressed={active}
              className={cn(CHROME_CHIP_CLASS, TAP_ALWAYS)}
              style={chromeChipStyle(theme, active)}
            >
              <span aria-hidden className="mr-1 inline-block h-2 w-2 rounded-full align-middle" style={{ background: CATEGORY_COLORS[c] }} />
              {CATEGORY_LABELS[c]}{' '}
              <span className="tabular-nums opacity-70">{counts[c].toLocaleString()}</span>
            </button>
          </React.Fragment>
        )
      })}
    </div>
  )
}
