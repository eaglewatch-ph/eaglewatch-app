'use client'

import type { ReactNode } from 'react'

export type Tile = {
  key: string
  label: string
  value: ReactNode
  /** Colour when the count is above zero (a zero tile is always neutral). */
  tone: 'red' | 'amber' | 'gray' | 'blue' | 'green'
  zero: boolean
  onClick: () => void
}

const toneClass: Record<Tile['tone'], string> = {
  red: 'border-red-300 bg-red-50 text-red-800',
  amber: 'border-amber-300 bg-amber-50 text-amber-900',
  gray: 'border-gray-200 bg-white text-gray-800',
  blue: 'border-blue-200 bg-blue-50 text-blue-900',
  green: 'border-green-200 bg-green-50 text-green-900',
}

/** Row of clickable summary tiles; each one jumps to the tab / filter that lists what it counts. */
export default function SummaryTiles({ tiles }: { tiles: Tile[] }) {
  return (
    <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-7" role="group" aria-label="Summary">
      {tiles.map((t) => (
        <button key={t.key} type="button" onClick={t.onClick}
          className={`rounded-lg border px-3 py-2 text-left transition-colors hover:brightness-95 ${t.zero ? 'border-gray-200 bg-white text-gray-500' : toneClass[t.tone]}`}>
          <div className="text-lg font-semibold tabular-nums leading-tight">{t.value}</div>
          <div className="text-xs">{t.label}</div>
        </button>
      ))}
    </div>
  )
}
