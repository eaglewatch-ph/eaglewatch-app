// Renders a table of number inputs for Mon–Sun, one row per shift type.
// Each input's `name` attribute is `{prefix}_{day}` (e.g. "auth_ds_mon").
// Works with HTML form submission and server actions — no JS state required.
'use client'

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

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
      <table className="w-full text-sm border border-gray-200 rounded-lg overflow-hidden">
        <thead>
          <tr className="bg-gray-50 border-b border-gray-200">
            <th className="text-left px-3 py-2 font-medium text-gray-600 w-36">Shift / Type</th>
            {DAY_LABELS.map((label, i) => (
              <th key={DAYS[i]} className="text-center px-2 py-2 font-medium text-gray-600 min-w-[60px]">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((row) => (
            <tr key={row.prefix} className="hover:bg-gray-50">
              <td className="px-3 py-2 text-gray-700 font-medium whitespace-nowrap">{row.label}</td>
              {DAYS.map((day) => {
                const fieldName = `${row.prefix}_${day}`
                return (
                  <td key={day} className="px-2 py-2 text-center">
                    <input
                      type="number"
                      name={fieldName}
                      defaultValue={defaultValues[fieldName] ?? 0}
                      min="0"
                      className="w-14 text-center border border-gray-300 rounded px-1 py-1 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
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
