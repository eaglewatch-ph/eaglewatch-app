'use client'

import { useEffect, useId, useMemo, useState } from 'react'
import {
  TRAVEL_HOUR_OPTIONS,
  TRAVEL_MINUTE_OPTIONS,
  TRAVEL_QUICK_PICKS,
  splitMinutes,
  joinMinutes,
  formatCanonicalTravelTime,
  describeTravelMinutes,
} from '@/lib/accessibility/travel-capture'
import { parseTravelMinutes } from '@/lib/accessibility/travel-bands'

/**
 * One-way travel-time picker. Replaces the free-text inputs that fed
 * `employees.travel_time_to_detachment` / `travel_time_home` / `travel_time`.
 *
 * Contract mirrors `ModeOfTransportationInput`: a hidden read-only text input
 * carries the canonical `"NN mins"` string under the caller's `name`, so no
 * server action signature changes — only the shape of what arrives.
 *
 * Deliberately does NOT show the resulting A–F grade. A guard who can see the
 * band while answering has an incentive to under-report; grading and the
 * claim-vs-computed verification stay admin-side (spec §Verification column).
 */
export default function TravelDurationInput({
  name,
  defaultValue,
  required,
  label = 'Travel time',
  hint,
  help,
  mirrorValue = null,
  onSerializedChange,
}: {
  name: string
  defaultValue?: string | null
  /** Renders the label + required mark. Pass `null` when the caller supplies one. */
  label?: string | null
  required?: boolean
  hint?: string
  /** A small grey line under the label (the admin-configured help text on the guard form). */
  help?: string
  /**
   * When set, this field MIRRORS another one: the controls collapse and the
   * given string is what gets posted. Own state is untouched, so unmirroring
   * restores exactly what the person had picked. Used by `TravelTimePair`'s
   * "same as going to detachment" shortcut.
   */
  mirrorValue?: string | null
  /** Reports the string this field is currently posting, for a mirroring sibling. */
  onSerializedChange?: (value: string) => void
}) {
  const uid = useId()
  const hoursId = `${uid}-h`
  const minutesId = `${uid}-m`
  const labelId = `${uid}-label`
  const legacyId = `${uid}-legacy`

  // Legacy round-trip. A stored value we can read seeds the control exactly
  // (including a non-5-multiple remainder like "0.6" -> 36, so opening and
  // re-saving a form never silently rounds someone's claim). A value we
  // cannot read is surfaced verbatim instead of being swallowed.
  const raw = (defaultValue ?? '').trim()
  const initialMinutes = useMemo(() => parseTravelMinutes(raw), [raw])
  const legacyUnreadable = raw !== '' && initialMinutes === null

  const [total, setTotal] = useState<number>(initialMinutes ?? 0)
  // Explicitly emptied via the Clear button. Distinct from "0h 0m", which means
  // "nothing picked yet" — see the serialisation note below.
  const [cleared, setCleared] = useState(false)

  const { hours, minutes } = splitMinutes(total)

  // "Nothing picked" (0h 0m) is handled differently depending on whether the
  // form is ASKING for an answer right now:
  //   required   (accessibility report) -> post '', so the browser blocks the
  //              submit until the person actually re-answers.
  //   optional   (admin employee form)  -> pass the stored text straight
  //              through, so saving an unrelated tab never silently wipes a
  //              claim nobody was editing.
  //
  // Two properties this has to hold, both of which cost real data if missed:
  //   * it keys on the CURRENT total, never on "was this ever touched" — else
  //     picking 15m and undoing back to 0h 0m posts '' and blanks the column;
  //   * the fallback covers READABLE stored values too, not just unreadable
  //     ones — landing on 0h 0m while fiddling must not delete a good claim.
  // Emptying the field on purpose is the Clear button's job, and only its job.
  const ownSerialized = cleared
    ? ''
    : total > 0
      ? formatCanonicalTravelTime(total)
      : !required && raw !== ''
        ? raw
        : ''

  // Mirroring overrides what is POSTED without disturbing own state, so
  // unticking "same as going" restores exactly what was picked here before.
  const mirrored = mirrorValue !== null
  const serialized = mirrored ? mirrorValue : ownSerialized

  useEffect(() => {
    onSerializedChange?.(ownSerialized)
  }, [ownSerialized, onSerializedChange])

  function pick(next: number) {
    setCleared(false)
    setTotal(next)
  }

  function clear() {
    setCleared(true)
    setTotal(0)
  }

  // Keep an off-step remainder selectable so the initial value survives a
  // save the user never intended to change.
  const minuteOptions = useMemo(() => {
    const opts = [...TRAVEL_MINUTE_OPTIONS]
    if (!opts.includes(minutes)) opts.push(minutes)
    return opts.sort((a, b) => a - b)
  }, [minutes])

  function setHours(h: number) { pick(joinMinutes(h, minutes)) }
  function setMinutes(m: number) { pick(joinMinutes(hours, m)) }

  const selectCls =
    // `h-11`, not `min-h-11`: this feeds two native <select>s, and WebKit
    // ignores min-height on a select (~23px on an iPhone). See TAP_SELECT_* in
    // lib/ui/tap-target.ts.
    'w-full h-11 md:h-10 text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2.5 bg-white ' +
    'focus:outline-none focus:ring-2 focus:ring-blue-500'

  return (
    <div role="group" aria-labelledby={label ? labelId : undefined}>
      {label && (
        <label id={labelId} className="block text-sm font-medium text-gray-700 mb-1">
          {label} {required && <span className="text-red-500">*</span>}
        </label>
      )}

      {help ? <p className="mb-1 text-xs text-gray-500">{help}</p> : null}

      {/* Hidden field carries the canonical "NN mins" string to the server
          action. 0h 0m serialises to '' so `required` blocks a blank answer
          (the parser rejects <= 0 anyway). */}
      <input
        type="text"
        name={name}
        value={serialized}
        readOnly
        required={required}
        pattern=".+"
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
      />

      {mirrored ? (
        <p className="text-sm text-gray-500 tabular-nums border border-dashed border-gray-300 rounded-lg px-3 py-2.5">
          {serialized
            ? `Same as going to detachment — ${describeTravelMinutes(parseTravelMinutes(serialized))}`
            : 'Same as going to detachment — pick that one first.'}
        </p>
      ) : (
        <>

      {legacyUnreadable && !cleared && (
        <p
          id={legacyId}
          className="mb-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2"
        >
          Previously recorded as &ldquo;{raw}&rdquo; — please pick the closest duration below.
          {!required && ' Leaving it unpicked keeps the old text as-is.'}
        </p>
      )}

      <div className="flex flex-wrap gap-2 mb-2">
        {TRAVEL_QUICK_PICKS.map((m) => {
          const active = total === m
          return (
            <button
              key={m}
              type="button"
              aria-pressed={active}
              onClick={() => pick(m)}
              className={`min-h-11 px-3 rounded-lg border text-sm tabular-nums transition-colors ${
                active
                  ? 'border-blue-600 bg-blue-50 text-blue-700 font-medium'
                  : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
              }`}
            >
              {describeTravelMinutes(m)}
            </button>
          )
        })}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor={hoursId} className="block text-xs text-gray-500 mb-1">Hours</label>
          <select
            id={hoursId}
            value={hours}
            onChange={(e) => setHours(Number(e.target.value))}
            aria-describedby={legacyUnreadable ? legacyId : undefined}
            className={selectCls}
          >
            {TRAVEL_HOUR_OPTIONS.map((h) => (
              <option key={h} value={h}>{h}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={minutesId} className="block text-xs text-gray-500 mb-1">Minutes</label>
          <select
            id={minutesId}
            value={minutes}
            onChange={(e) => setMinutes(Number(e.target.value))}
            className={selectCls}
          >
            {minuteOptions.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="mt-1.5 flex items-center justify-between gap-3">
        <p className="text-xs text-gray-500 tabular-nums" aria-live="polite">
          {total > 0
            ? `≈ ${describeTravelMinutes(total)} one way`
            : cleared
              ? 'Cleared — nothing will be recorded.'
              : 'No duration selected yet.'}
        </p>
        {/* Only offered where the field is optional. On a required form there is
            nothing legitimate to clear TO — the person has to answer. */}
        {!required && ownSerialized !== '' && (
          <button
            type="button"
            onClick={clear}
            className="shrink-0 text-xs text-gray-500 underline underline-offset-2 hover:text-gray-800 min-h-11 px-1"
          >
            Clear
          </button>
        )}
      </div>

        </>
      )}

      {hint && <p className="mt-1 text-xs text-gray-400">{hint}</p>}
    </div>
  )
}
