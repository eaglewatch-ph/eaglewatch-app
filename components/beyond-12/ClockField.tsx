'use client'

// One clock moment of the report: a PHT date and a PHT time, side by side. The form pre-fills the DATE from the time (night shifts
// cross midnight); the supervisor can change either, and what is typed is what is stored. A failed check marks the TIME input
// (aria-invalid) and shows the note under the pair.

const inputCls =
  'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 aria-[invalid=true]:border-red-500'

export default function ClockField({
  name,
  label,
  date,
  time,
  onDateChange,
  onTimeChange,
  invalid = false,
  note,
}: {
  /** Form field prefix: renders `<name>_date` and `<name>_time`. */
  name: string
  label: string
  date: string
  time: string
  onDateChange: (value: string) => void
  onTimeChange: (value: string) => void
  invalid?: boolean
  /** Red note under the pair, shown with `invalid`. */
  note?: string
}) {
  return (
    <div>
      <label htmlFor={`${name}_time`} className="block text-sm font-medium text-gray-700 mb-1">{label}</label>
      <div className="grid grid-cols-2 gap-3">
        <input
          id={`${name}_date`} name={`${name}_date`} type="date" value={date} aria-label={`${label} date`}
          onChange={(e) => onDateChange(e.target.value)} className={inputCls}
        />
        <input
          id={`${name}_time`} name={`${name}_time`} type="time" value={time}
          aria-invalid={invalid || undefined} aria-describedby={invalid ? `${name}_note` : undefined}
          onChange={(e) => onTimeChange(e.target.value)} className={inputCls}
        />
      </div>
      {invalid && <p id={`${name}_note`} className="mt-1 text-xs text-red-600">{note ?? 'Needed for Final'}</p>}
    </div>
  )
}
