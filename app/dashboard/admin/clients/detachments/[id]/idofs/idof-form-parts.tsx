// Pieces of the IDOF line form shared with the first line on "Add Detachment" (../../new/FirstManhoursLine.tsx).
import { Fragment, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export const DOW = [
  { ds: 'mon_ds_count', ns: 'mon_ns_count', label: 'Mon' },
  { ds: 'tue_ds_count', ns: 'tue_ns_count', label: 'Tue' },
  { ds: 'wed_ds_count', ns: 'wed_ns_count', label: 'Wed' },
  { ds: 'thu_ds_count', ns: 'thu_ns_count', label: 'Thu' },
  { ds: 'fri_ds_count', ns: 'fri_ns_count', label: 'Fri' },
  { ds: 'sat_ds_count', ns: 'sat_ns_count', label: 'Sat' },
  { ds: 'sun_ds_count', ns: 'sun_ns_count', label: 'Sun' },
] as const

export type Shift = 'ds' | 'ns'
export const SHIFTS: { key: Shift; title: string; lower: string }[] = [
  { key: 'ds', title: 'Day Shift', lower: 'day shift' },
  { key: 'ns', title: 'Night Shift', lower: 'night shift' },
]

// Sum of one shift's seven count inputs; blank / non-numeric counts as 0.
export function sumShift(get: (name: string) => unknown, shift: Shift): number {
  return DOW.reduce((total, d) => {
    const n = Number(get(d[shift]))
    return total + (Number.isFinite(n) ? n : 0)
  }, 0)
}

/** Count-grid shortcuts. The inputs are uncontrolled, so set `.value` on the elements themselves: React sees no event,
 *  so the caller then does what an edit would. False when there is no Monday input to copy from. */
export function fillShiftCounts(form: HTMLFormElement, shift: Shift, mode: 'copy' | 'weekdays', prefix = ''): boolean {
  const monday = form.elements.namedItem(prefix + DOW[0][shift])
  if (!(monday instanceof HTMLInputElement)) return false
  const base = monday.value.trim() === '' ? '0' : monday.value
  DOW.forEach((d, i) => {
    if (i === 0) return
    const el = form.elements.namedItem(prefix + d[shift])
    if (el instanceof HTMLInputElement) el.value = i >= 5 && mode === 'weekdays' ? '0' : base
  })
  monday.value = base
  return true
}

const SHORTCUT = 'inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium text-link hover:bg-muted disabled:opacity-50 disabled:pointer-events-none'

export function IdofCountsGrid({ prefix = '', defaultValue, totals, onFill, disabled }: {
  /** Put before every input's name (the create form, where the plain names are taken). */
  prefix?: string
  defaultValue: (name: string) => number
  totals: { ds: number; ns: number }
  onFill: (shift: Shift, mode: 'copy' | 'weekdays') => void
  disabled?: boolean
}) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-foreground">Guard counts per day</p>
      {/* The Total column shows from sm up: on a phone the seven day inputs need its width, and the
          combined line under the grid already shows each shift's total. */}
      <div className="grid grid-cols-[auto_repeat(7,minmax(0,1fr))] sm:grid-cols-[auto_repeat(7,minmax(0,1fr))_auto] gap-2 items-center">
        <span className="text-xs font-medium text-muted-foreground"></span>
        {DOW.map(({ label }) => (
          <span key={label} className="text-xs font-medium text-muted-foreground text-center">{label}</span>
        ))}
        <span className="hidden sm:block text-xs font-medium text-muted-foreground text-center pl-1">Total</span>
        {SHIFTS.map(({ key, title, lower }) => (
          <Fragment key={key}>
            <span className="text-xs font-semibold text-foreground pr-2">{title}</span>
            {DOW.map((d) => (
              <input key={d[key]} type="number" name={prefix + d[key]} min="0" aria-label={`${d.label} ${lower}`}
                defaultValue={defaultValue(d[key])}
                className={cn(TAP_MD, 'w-full border border-input rounded-md px-2 py-1.5 text-base md:text-sm text-center')} />
            ))}
            <span className="hidden sm:block text-sm font-semibold text-foreground text-center pl-1 tabular-nums">
              <span className="sr-only">{title} weekly total: </span>{totals[key]}
            </span>
          </Fragment>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {SHIFTS.map(({ key, title }) => (
          <div key={key} className="flex flex-wrap items-center gap-1">
            <span className="text-xs font-semibold text-foreground pr-1">{title}:</span>
            <button type="button" disabled={disabled} onClick={() => onFill(key, 'copy')}
              aria-label={`Copy Monday to all days (${title})`}
              className={SHORTCUT}
              /* tap-ok: compact text shortcut under the count grid, like the Today buttons; the count inputs are the full-size targets. */
            >
              Copy Monday to all days
            </button>
            <button type="button" disabled={disabled} onClick={() => onFill(key, 'weekdays')}
              aria-label={`Weekdays only (${title})`}
              className={SHORTCUT}
              /* tap-ok: compact text shortcut under the count grid, like the Today buttons; the count inputs are the full-size targets. */
            >
              Weekdays only
            </button>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        Combined weekly total: <span className="font-semibold tabular-nums">{totals.ds + totals.ns}</span>
        <span> (Day {totals.ds} + Night {totals.ns})</span>
      </p>
    </div>
  )
}

export function AutoCloseQuestion({ name, helpId, defaultValue, error }: {
  name: string
  helpId: string
  /** The stored answer; neither radio is picked when absent. */
  defaultValue?: boolean | null
  error?: ReactNode
}) {
  return (
    <fieldset className="rounded-lg border bg-warning-bg px-3 py-2" aria-describedby={helpId}>
      <legend className="px-1 text-sm font-medium text-foreground">Close this store automatically when this line ends? *</legend>
      <div className="flex flex-col gap-1 sm:flex-row sm:gap-6">
        <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-foreground')}>
          {/* tap-ok: the wrapping <label> (TAP_MD) is the 44px target */}
          <input type="radio" name={name} value="yes" required defaultChecked={defaultValue === true} />
          Yes, close it automatically a few days after this line ends
        </label>
        <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-foreground')}>
          {/* tap-ok: the wrapping <label> (TAP_MD) is the 44px target */}
          <input type="radio" name={name} value="no" required defaultChecked={defaultValue === false} />
          No, keep the store open
        </label>
      </div>
      <p id={helpId} className="text-xs text-muted-foreground mt-1">
        The store is closed 3 days after the last day, once no guards are posted. Your answer is shown on the Anomalies page.
      </p>
      {error}
    </fieldset>
  )
}
