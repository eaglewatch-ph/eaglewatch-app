'use client'

import { useState } from 'react'
import { INCIDENT_TYPES_BY_CATEGORY, type RiskCategory } from '@/types/reports'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { COLOUR_HINTS } from '@/lib/mcdo-form/colour-hints'

const CODES: { key: RiskCategory; label: string; severity: string; dot: string; border: string; activeBg: string }[] = [
  { key: 'blue',   label: 'Code Blue',   severity: 'Highly Critical', dot: 'bg-blue-500',   border: 'border-blue-400',   activeBg: 'bg-blue-50 text-blue-900' },
  { key: 'red',    label: 'Code Red',    severity: 'High Risk',       dot: 'bg-red-500',    border: 'border-red-400',    activeBg: 'bg-red-50 text-red-900' },
  { key: 'orange', label: 'Code Orange', severity: 'Medium Risk',     dot: 'bg-orange-500', border: 'border-orange-400', activeBg: 'bg-orange-50 text-orange-900' },
  { key: 'green',  label: 'Code Green',  severity: 'Low Risk',        dot: 'bg-green-500',  border: 'border-green-400',  activeBg: 'bg-green-50 text-green-900' },
]

interface Props {
  defaultCategory?: RiskCategory
  defaultType?: string | null
  /**
   * Read-only mode. The Risk Code grid is a set of <button>s and the
   * risk_category field is an sr-only validation shim, so NEITHER is reached by
   * an ancestor `disabled` fieldset or by a sibling field's `disabled` prop —
   * they have to be gated explicitly. Defaults to false, so the four other
   * callers (guard UIR new/revise, SA critical-incident new/detail) are
   * unaffected.
   */
  disabled?: boolean
}

export default function IncidentClassificationSelect({ defaultCategory, defaultType, disabled = false }: Props) {
  const [category, setCategory] = useState<RiskCategory | null>(defaultCategory ?? null)
  const [incidentType, setIncidentType] = useState<string>(defaultType ?? '')

  const types = category ? INCIDENT_TYPES_BY_CATEGORY[category] : []

  function handleCategoryChange(cat: RiskCategory) {
    setCategory(cat)
    setIncidentType('')
  }

  return (
    <div className="space-y-4">
      <div>
        <p className="block text-sm font-medium text-gray-700 mb-2">
          Risk Code <span className="text-red-500">*</span>
        </p>
        <div className="grid grid-cols-2 gap-3">
          {CODES.map(({ key, label, severity, dot, border, activeBg }) => {
            const isSelected = category === key
            return (
              <button
                key={key}
                type="button"
                disabled={disabled}
                onClick={() => handleCategoryChange(key)}
                className={cn(TAP_MD, `flex items-center gap-3 border-2 rounded-xl px-4 py-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                  isSelected
                    ? `${border} ${activeBg} ring-2 ring-offset-1 ring-${key === 'blue' ? 'blue' : key === 'red' ? 'red' : key === 'orange' ? 'orange' : 'green'}-300`
                    : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
                }`)}
              >
                <span className={`w-3 h-3 rounded-full flex-shrink-0 ${dot}`} />
                <span>
                  <span className="block text-xs font-bold">{label}</span>
                  <span className="block text-xs opacity-60">{severity}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {category && COLOUR_HINTS[category] && (
        <p className="text-xs text-gray-500 -mt-2" data-testid="colour-hint">{COLOUR_HINTS[category]}</p>
      )}

      {/*
        Hidden + native-select shim so the browser's form-validation kicks in
        when the user submits without picking a Risk Code. A bare hidden
        input ignores `required`, so we pair it with a visually-hidden
        <select> whose `required` attribute is honored. The error message
        ("Please pick a risk code") shows next to the Risk Code grid above.
      */}
      <select
        name="risk_category"
        required
        disabled={disabled}
        aria-hidden="true"
        tabIndex={-1}
        value={category ?? ''}
        onChange={() => {/* category is driven by the buttons above */}}
        className="sr-only"
      >
        <option value="">—</option>
        {CODES.map(({ key }) => (
          <option key={key} value={key}>{key}</option>
        ))}
      </select>

      {category && (
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Incident Type <span className="text-red-500">*</span>
          </label>
          <select
            name="incident_type"
            required
            disabled={disabled}
            value={incidentType}
            onChange={(e) => setIncidentType(e.target.value)}
            className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white disabled:bg-gray-50 disabled:text-gray-500')}
          >
            <option value="">— Select incident type —</option>
            {types.map(({ label, code }) => (
              <option key={label} value={label}>
                {label}{code ? ` (${code})` : ''}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  )
}
