'use client'

import { useState } from 'react'
import type { UniformHygieneDeviation } from '@/types/reports'
import { TAP_MD } from '@/lib/ui/tap-target'

type DeviationType = UniformHygieneDeviation['type']

interface Props {
  /** Form field name. The value is JSON.stringify(entries). [] means "No Deviations". */
  name: string
  defaultValue?: UniformHygieneDeviation[]
  required?: boolean
}

const OPTIONS: { type: DeviationType; label: string; placeholder: string }[] = [
  { type: 'haircut', label: 'Haircut / Facial Hair', placeholder: 'e.g. haircut overdue, beard not trimmed' },
  { type: 'uniform', label: 'Uniform',               placeholder: 'e.g. incomplete pershing cap, missing belt' },
]

export default function DeviationPicker({ name, defaultValue = [], required }: Props) {
  const [entries, setEntries] = useState<UniformHygieneDeviation[]>(defaultValue)
  // "No Deviations" mode is the explicit "user has reviewed and there are none" state.
  // It is set when the user clicks the No Deviations chip; cleared when they pick any deviation.
  const [noDeviations, setNoDeviations] = useState<boolean>(defaultValue.length === 0 && hasInteracted(defaultValue))

  function hasInteracted(d: UniformHygieneDeviation[]) {
    // We can't actually distinguish "untouched" from "explicitly no" on first render —
    // assume any provided defaultValue=[] when editing means "no deviations" was confirmed.
    return Array.isArray(d)
  }

  function isPicked(t: DeviationType) {
    return entries.some((e) => e.type === t)
  }

  function togglePick(t: DeviationType) {
    setNoDeviations(false)
    setEntries((prev) => {
      if (prev.some((e) => e.type === t)) {
        return prev.filter((e) => e.type !== t)
      }
      return [...prev, { type: t, note: '' }]
    })
  }

  function pickNoDeviations() {
    setNoDeviations(true)
    setEntries([])
  }

  function updateNote(t: DeviationType, note: string) {
    setEntries((prev) => prev.map((e) => (e.type === t ? { ...e, note } : e)))
  }

  // When `required`, the form needs at least one of: deviations selected (with notes), or "No Deviations" toggled.
  // We satisfy native HTML required by emitting an empty string when neither, otherwise the JSON.
  const stateValid = noDeviations || (entries.length > 0 && entries.every((e) => e.note.trim().length > 0))
  const submitValue = stateValid ? JSON.stringify(entries) : ''

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-2">
        Uniform / Hygiene Deviations {required && <span className="text-red-500">*</span>}
      </label>

      <input type="hidden" name={name} value={submitValue} required={required} />

      <div className="flex flex-wrap gap-2 mb-3">
        {OPTIONS.map(({ type, label }) => {
          const picked = isPicked(type)
          return (
            <button
              key={type}
              type="button"
              onClick={() => togglePick(type)}
              className={`${TAP_MD} px-3 py-1.5 rounded-full border text-sm font-medium transition-colors ${
                picked
                  ? 'bg-amber-100 border-amber-300 text-amber-800'
                  : 'bg-white border-gray-300 text-gray-600 hover:bg-gray-50'
              }`}
            >
              {label}
            </button>
          )
        })}
        <button
          type="button"
          onClick={pickNoDeviations}
          className={`${TAP_MD} px-3 py-1.5 rounded-full border text-sm font-medium transition-colors ${
            noDeviations
              ? 'bg-green-100 border-green-300 text-green-800'
              : 'bg-white border-gray-300 text-gray-600 hover:bg-gray-50'
          }`}
        >
          No Deviations
        </button>
      </div>

      {entries.length > 0 && (
        <div className="space-y-3">
          {entries.map((e) => {
            const opt = OPTIONS.find((o) => o.type === e.type)!
            return (
              <div key={e.type}>
                <label className="block text-xs font-medium text-gray-600 mb-1">{opt.label} — note</label>
                <input
                  type="text"
                  value={e.note}
                  onChange={(ev) => updateNote(e.type, ev.target.value)}
                  placeholder={opt.placeholder}
                  className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
                />
              </div>
            )
          })}
        </div>
      )}

      {required && !stateValid && (
        <p className="text-xs text-gray-500 mt-2">
          Pick &quot;No Deviations&quot;, or pick the deviation type(s) and add a short note for each.
        </p>
      )}
    </div>
  )
}
