'use client'

// app/dashboard/admin/deployment/guard-movement/calendar/TypesFilterPopover.tsx
//
// Compact "Types · 20/24" popover replacing the old 24-chip wall + legend.
// Checklist of all movement types grouped by category, with the shared
// status-pill dot next to each label (the legend semantics live here now).
// State is owned by the parent (a Set of OFF type keys).

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Checkbox } from '@/components/ui/checkbox'
import { MOVEMENT_TYPE_GROUPS, ALL_CALENDAR_TYPES } from '@/lib/movements/calendar'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { employeeStatusDotClass } from '@/lib/employee-status-tone'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  offTypes: Set<string>
  onChange: (next: Set<string>) => void
}

export default function TypesFilterPopover({ offTypes, onChange }: Props) {
  const onCount = ALL_CALENDAR_TYPES.length - offTypes.size

  function toggle(type: string, checked: boolean) {
    const next = new Set(offTypes)
    if (checked) next.delete(type)
    else next.add(type)
    onChange(next)
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 md:min-h-[36px]')}
        >
          Types · {onCount}/{ALL_CALENDAR_TYPES.length}
          <svg className="h-3.5 w-3.5 text-gray-400" viewBox="0 0 20 20" fill="currentColor" aria-hidden>
            <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.17l3.71-3.94a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
          </svg>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 max-h-[60dvh] overflow-y-auto p-3 space-y-3">
        <div className="flex items-center justify-between text-xs">
          <button
            type="button"
            onClick={() => onChange(new Set())}
            className={cn(TAP_MD, 'inline-flex items-center md:inline-block text-blue-600 hover:underline')}
          >
            Select all
          </button>
          <button
            type="button"
            onClick={() => onChange(new Set(ALL_CALENDAR_TYPES))}
            className={cn(TAP_MD, 'inline-flex items-center md:inline-block text-gray-500 hover:underline')}
          >
            Clear
          </button>
        </div>
        {MOVEMENT_TYPE_GROUPS.map((g) => (
          <div key={g.label}>
            <div className="text-[11px] font-medium uppercase tracking-wide text-gray-400 mb-1">
              {g.label}
            </div>
            <div className="space-y-0.5">
              {g.types.map((t) => (
                // The 44px target is the ROW, not a hit slop on the 16px glyph:
                // at `space-y-0.5` two slops would overlap and the upper
                // checkbox would stop owning its own box (tap-target.ts trap 5).
                // A min-height on the label has no overhang, so the rows tile.
                <label key={t} className={cn(TAP_MD, 'flex items-center gap-2 rounded px-1 py-1 cursor-pointer hover:bg-gray-50')}>
                  <Checkbox
                    className={TAP_SLOP_FIXED_MD}
                    checked={!offTypes.has(t)}
                    onCheckedChange={(v) => toggle(t, v === true)}
                  />
                  <span className={`inline-block h-2 w-2 rounded-full ${employeeStatusDotClass(t)}`} />
                  <span className="text-sm text-gray-700">{MOVEMENT_LABEL[t] ?? t}</span>
                </label>
              ))}
            </div>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  )
}
