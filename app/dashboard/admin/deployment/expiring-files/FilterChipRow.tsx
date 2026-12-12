'use client'

import type { ReactNode } from 'react'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { chipClearOverrides, type FilterChip } from './filter-params'

/** The accessible name of a chip's × button. */
const CHIP_CLEAR_NAME: Record<FilterChip['param'], string> = {
  detachment: 'detachment', guard: 'guard', copy: 'copy status', estatus: 'guard status', type: 'document type', age: 'lapsed', month: 'month', window: 'window',
}

/** One removable "Filtered by" tag (a neutral tag, not the EWDS FilterChip toggle): the label and a × that clears it. Used here and by the page's calendar-link tags. */
export function FilterTag({ label, clearLabel, onClear }: { label: ReactNode; clearLabel: string; onClear: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border bg-background px-2.5 py-1 text-xs font-medium text-foreground">
      {label}
      <button
        type="button"
        aria-label={clearLabel}
        onClick={onClear}
        className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center -mr-1 rounded-full px-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50')}
      >
        ×
      </button>
    </span>
  )
}

/** "Filtered by:" chips with a × each, and Clear all from two chips up. Shared by this bar and the All-records filter box. */
export default function FilterChipRow({ chips, onChange }: { chips: FilterChip[]; onChange: (overrides: Record<string, string | null>) => void }) {
  if (chips.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="Active filters">
      <span className="text-xs font-medium text-muted-foreground">Filtered by:</span>
      {chips.map((c) => (
        <FilterTag key={c.param} label={c.label} clearLabel={`Clear ${CHIP_CLEAR_NAME[c.param]} filter`} onClear={() => onChange(chipClearOverrides(c.param))} />
      ))}
      {chips.length > 1 && (
        <button
          type="button"
          onClick={() => onChange(Object.assign({}, ...chips.map((c) => chipClearOverrides(c.param))))}
          className={cn(TAP_MD, 'rounded px-2 py-1 text-xs font-medium text-foreground underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50')}
        >
          Clear all
        </button>
      )}
    </div>
  )
}
