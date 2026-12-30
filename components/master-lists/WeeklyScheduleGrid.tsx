// Renders a table of number inputs for Mon–Sun, one row per shift type.
// Each input's `name` attribute is `{prefix}_{day}` (e.g. "auth_ds_mon").
// Works with HTML form submission and server actions — no JS state required.
'use client'

import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

export interface WeeklyRow {
  label: string
  prefix: string  // e.g. 'auth_ds' → generates name="auth_ds_mon" … "auth_ds_sun"
}

interface WeeklyScheduleGridProps {
  rows: WeeklyRow[]
  defaultValues?: Record<string, number>  // keyed by full field name e.g. "auth_ds_mon"
}

export default function WeeklyScheduleGrid({
  rows,
  defaultValues = {},
}: WeeklyScheduleGridProps) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm border rounded-lg overflow-hidden">
        <thead>
          <tr className="bg-muted border-b">
            <th className="text-left px-3 py-2 font-medium text-muted-foreground w-36">Shift / Type</th>
            {DAY_LABELS.map((label, i) => (
              <th key={DAYS[i]} className="text-center px-2 py-2 font-medium text-muted-foreground min-w-[60px]">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((row) => (
            <tr key={row.prefix} className="hover:bg-muted">
              <td className="px-3 py-2 font-medium whitespace-nowrap">{row.label}</td>
              {DAYS.map((day, i) => {
                const fieldName = `${row.prefix}_${day}`
                return (
                  <td key={day} className="px-2 py-2 text-center">
                    <input
                      type="number"
                      name={fieldName}
                      aria-label={`${row.label}, ${DAY_NAMES[i]}`}
                      defaultValue={defaultValues[fieldName] ?? 0}
                      min="0"
                      className={cn(TAP_MD, 'w-14 text-center border border-input rounded px-1 py-1 text-base md:text-sm')}
                    />
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
