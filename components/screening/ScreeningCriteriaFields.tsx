'use client'

import { useState } from 'react'
import { EDUCATION_LEVELS } from '@/lib/screening/education'
import { cmToFeetInches } from '@/lib/screening/height'
import type { ResolvedScreeningCriteria } from '@/lib/screening/types'

interface OwnRow {
  min_age: number | null
  max_age: number | null
  min_height_cm: number | null
  min_education: string | null
}

/**
 * Structured screening-criteria editor. Renders the screen_* form fields that
 * lib/screening/form.ts parses. When `inherited` is provided (detachment scope),
 * empty fields show the inherited client default as a hint.
 */
export function ScreeningCriteriaFields({
  own,
  inherited,
  scopeLabel,
}: {
  own: OwnRow | null
  inherited?: ResolvedScreeningCriteria | null
  scopeLabel: 'client' | 'detachment'
}) {
  const initFi = cmToFeetInches(own?.min_height_cm ?? null)
  const [ft, setFt] = useState<string>(initFi ? String(initFi.feet) : '')
  const [inch, setInch] = useState<string>(initFi ? String(initFi.inches) : '')

  const inheritHint = (
    field: 'min_age' | 'max_age' | 'min_height_cm' | 'min_education',
    render: (v: number | string) => string,
  ): string | null => {
    if (scopeLabel !== 'detachment' || !inherited) return null
    const v = inherited[field]
    if (v == null || inherited.sources[field] !== 'client') return null
    return `Inherits ${render(v)} from client`
  }

  const inputCls =
    'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

  const ageHint = inheritHint('min_age', (v) => `${v} yrs`)
  const maxAgeHint = inheritHint('max_age', (v) => `${v} yrs`)
  const eduHint = inheritHint('min_education', (v) => String(v))
  const heightHint = inheritHint('min_height_cm', (cm) => {
    const fi = cmToFeetInches(Number(cm))
    return fi ? `${fi.feet}'${fi.inches}"` : `${cm} cm`
  })

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-4">
      <div>
        <h3 className="text-base font-semibold text-gray-900">Screening Criteria</h3>
        <p className="text-xs text-gray-500 mt-0.5">
          Structured rules used by the Placement Finder.
          {scopeLabel === 'detachment'
            ? ' Leave a field blank to inherit the client default.'
            : ' These apply as defaults to every detachment under this client.'}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <label className="block">
          <span className="text-sm font-medium text-gray-700">Minimum age</span>
          <input type="number" name="screen_min_age" min={0} max={100}
            defaultValue={own?.min_age ?? ''} className={inputCls} placeholder="e.g. 21" />
          {ageHint && <span className="text-xs text-gray-400">{ageHint}</span>}
        </label>

        <label className="block">
          <span className="text-sm font-medium text-gray-700">Maximum age</span>
          <input type="number" name="screen_max_age" min={0} max={100}
            defaultValue={own?.max_age ?? ''} className={inputCls} placeholder="e.g. 45" />
          {maxAgeHint && <span className="text-xs text-gray-400">{maxAgeHint}</span>}
        </label>

        <div className="block">
          <span className="text-sm font-medium text-gray-700">Minimum height</span>
          <div className="flex items-center gap-2">
            <select name="screen_min_height_ft" aria-label="Feet" value={ft} onChange={(e) => { setFt(e.target.value); if (!e.target.value) setInch('') }} className={inputCls}>
              <option value="">— ft</option>
              {[4, 5, 6, 7].map((f) => <option key={f} value={f}>{f} ft</option>)}
            </select>
            <select name="screen_min_height_in" aria-label="Inches" value={inch} onChange={(e) => setInch(e.target.value)} className={inputCls}>
              <option value="">— in</option>
              {Array.from({ length: 12 }, (_, i) => <option key={i} value={i}>{i} in</option>)}
            </select>
          </div>
          {heightHint && <span className="text-xs text-gray-400">{heightHint}</span>}
        </div>

        <label className="block">
          <span className="text-sm font-medium text-gray-700">Minimum education</span>
          <select name="screen_min_education" defaultValue={own?.min_education ?? ''} className={inputCls}>
            <option value="">— No minimum{scopeLabel === 'detachment' ? ' (inherit)' : ''}</option>
            {EDUCATION_LEVELS.map((lvl) => <option key={lvl} value={lvl}>{lvl}</option>)}
          </select>
          {eduHint && <span className="text-xs text-gray-400">{eduHint}</span>}
        </label>
      </div>
    </div>
  )
}
