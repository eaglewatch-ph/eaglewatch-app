'use client'

import { useMemo, useState } from 'react'
import {
  MODE_OPTIONS,
  type ModeOption,
  parseModes,
  serializeModes,
} from '@/lib/mode-of-transportation'

export default function ModeOfTransportationInput({
  name,
  defaultValue,
  required,
  label = 'Mode of Transportation',
  help,
}: {
  name: string
  defaultValue?: string | null
  required?: boolean
  /** Renders the label + required mark. Pass `null` when the caller supplies one. */
  label?: string | null
  /** A small grey line under the label (the admin-configured help text on the guard form). */
  help?: string
}) {
  const initial = useMemo(() => parseModes(defaultValue), [defaultValue])
  const [selected, setSelected] = useState<Set<ModeOption>>(new Set(initial.selected))
  const [otherEnabled, setOtherEnabled] = useState<boolean>(initial.other.length > 0)
  const [otherText, setOtherText] = useState<string>(initial.other)

  function toggle(opt: ModeOption) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(opt)) next.delete(opt)
      else next.add(opt)
      return next
    })
  }

  const serialized = serializeModes({
    selected: Array.from(selected),
    other: otherEnabled ? otherText : '',
  })

  const total = selected.size + (otherEnabled && otherText.trim() ? 1 : 0)

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        {label ? (
          <label className="block text-sm font-medium text-gray-700">
            {label} {required && <span className="text-red-500">*</span>}
          </label>
        ) : (
          <span />
        )}
        {total > 0 && (
          <span className="text-xs text-blue-600 font-medium">{total} selected</span>
        )}
      </div>

      {/* Hidden field carries the canonical string to the server action.
          required + pattern asserts at least one option (or Other text) is set. */}
      {help ? <p className="mb-1 text-xs text-gray-500">{help}</p> : null}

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

      <div className="border border-gray-300 bg-white rounded-xl divide-y divide-gray-100 overflow-hidden">
        {MODE_OPTIONS.map((opt) => {
          const checked = selected.has(opt)
          return (
            <label
              key={opt}
              className={`flex items-center gap-3 px-4 py-2.5 cursor-pointer transition-colors ${
                checked ? 'bg-blue-50' : 'hover:bg-gray-50'
              }`}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => toggle(opt)}
                className="w-4 h-4 text-blue-600 rounded border-gray-300"
              />
              <span className={`text-sm ${checked ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
                {opt}
              </span>
              {checked && (
                <svg className="ml-auto w-4 h-4 text-blue-600 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              )}
            </label>
          )
        })}

        <div className={otherEnabled ? 'bg-blue-50' : ''}>
          <label className="flex items-center gap-3 px-4 py-2.5 cursor-pointer hover:bg-gray-50">
            <input
              type="checkbox"
              checked={otherEnabled}
              onChange={(e) => {
                setOtherEnabled(e.target.checked)
                if (!e.target.checked) setOtherText('')
              }}
              className="w-4 h-4 text-blue-600 rounded border-gray-300"
            />
            <span className={`text-sm ${otherEnabled ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
              Other (specify)
            </span>
          </label>
          {otherEnabled && (
            <div className="px-4 pb-3">
              <input
                type="text"
                value={otherText}
                onChange={(e) => setOtherText(e.target.value)}
                placeholder="Type your mode of transportation…"
                className="w-full min-h-11 md:min-h-0 md:h-10 text-base md:text-sm border border-gray-300 bg-white rounded-md px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
