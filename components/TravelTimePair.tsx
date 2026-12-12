'use client'

import { useId, useState } from 'react'
import TravelDurationInput from './TravelDurationInput'

/**
 * The two travel-time questions on an accessibility report — "going to
 * detachment" and "going back home" — plus a shortcut for the common case
 * where they are the same trip in reverse.
 *
 * ~2,000 guards answer this on a phone every 15 days, and the return leg is
 * usually identical, so the tick saves the slower half of the form. It is a
 * pure convenience: it starts UNTICKED, because silently coupling two stored
 * values would mean a guard editing only the outbound leg quietly rewrites the
 * return one too.
 *
 * An admin can hide either leg or make it optional (the guard accessibility form settings): a hidden leg is not rendered, so it is not
 * posted and the server keeps the stored value; the "same time" shortcut exists only while BOTH legs are shown. Every prop defaults to
 * the original behaviour, so the other callers are unchanged.
 *
 * The mirroring is display + submission only — the "home" picker keeps its own
 * state the whole time, so unticking restores exactly what was there before.
 */
export default function TravelTimePair({
  toName,
  homeName,
  toDefault,
  homeDefault,
  required,
  toRequired = required,
  homeRequired = required,
  showTo = true,
  showHome = true,
  toLabel = 'Going to Detachment',
  homeLabel = 'Going back Home',
  toHelp,
  homeHelp,
}: {
  toName: string
  homeName: string
  toDefault?: string | null
  homeDefault?: string | null
  required?: boolean
  /** Per-leg override of `required`. */
  toRequired?: boolean
  homeRequired?: boolean
  /** false = the leg is not rendered at all (not posted). */
  showTo?: boolean
  showHome?: boolean
  toLabel?: string
  homeLabel?: string
  toHelp?: string
  homeHelp?: string
}) {
  const uid = useId()
  const sameId = `${uid}-same`

  const [toValue, setToValue] = useState<string>('')
  const [same, setSame] = useState(false)

  if (!showTo && !showHome) return null
  const both = showTo && showHome

  return (
    <div className="space-y-4">
      {showTo && (
        <TravelDurationInput
          name={toName}
          label={toLabel}
          help={toHelp}
          required={toRequired}
          defaultValue={toDefault}
          onSerializedChange={setToValue}
        />
      )}

      {showHome && (
        <div>
          {both && (
            <label
              htmlFor={sameId}
              className="mb-1.5 flex min-h-11 cursor-pointer items-center gap-2 text-sm text-gray-700"
            >
              <input
                id={sameId}
                type="checkbox"
                checked={same}
                onChange={(e) => setSame(e.target.checked)}
                className="h-4 w-4 rounded border-gray-300 text-blue-600"
              />
              Going back home takes the same time
            </label>
          )}

          <TravelDurationInput
            name={homeName}
            label={homeLabel}
            help={homeHelp}
            required={homeRequired}
            defaultValue={homeDefault}
            mirrorValue={both && same ? toValue : null}
          />
        </div>
      )}
    </div>
  )
}
