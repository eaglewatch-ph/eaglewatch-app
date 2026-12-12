'use client'

import { useState } from 'react'

interface RatingInputProps {
  name: string
  label: string
  defaultValue?: number | null
  onChange?: (value: number | null) => void
  /** Maximum rating value. Defaults to 10. Renders that many buttons (1..maxRating). */
  maxRating?: number
}

export default function RatingInput({ name, label, defaultValue, onChange, maxRating = 10 }: RatingInputProps) {
  const [selected, setSelected] = useState<number | null>(defaultValue ?? null)

  function colorFor(n: number) {
    if (selected !== n) return 'bg-gray-100 text-gray-600 hover:bg-gray-200'
    // Scale red/amber/green thresholds to the chosen max so 1..maxRating ladders correctly.
    const lowThreshold = Math.ceil(maxRating * 0.4)
    const midThreshold = Math.ceil(maxRating * 0.6)
    if (n <= lowThreshold) return 'bg-red-500 text-white'
    if (n <= midThreshold) return 'bg-amber-500 text-white'
    return 'bg-green-600 text-white'
  }

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-2">{label}</label>
      <div className="flex gap-1.5 flex-wrap">
        {Array.from({ length: maxRating }, (_, i) => i + 1).map((n) => (
          <button
            key={n}
            type="button"
            onClick={() => { const v = n === selected ? null : n; setSelected(v); onChange?.(v) }}
            className={`w-11 h-11 rounded-full text-sm font-semibold transition-colors flex-shrink-0 ${colorFor(n)}`}
          >
            {n}
          </button>
        ))}
      </div>
      <input type="hidden" name={name} value={selected ?? ''} />
    </div>
  )
}
