'use client'

import type { ReactNode } from 'react'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { UNFILLED_LEGEND } from '@/lib/sa-territories/palette'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import TerritoryMapDynamic from './TerritoryMap.dynamic'
import type { TerritoryMapProps } from './TerritoryMapView'

export type ColorBy = 'sa' | 'unfilled'

const COLORS = [
  { value: 'sa', label: 'SA' },
  { value: 'unfilled', label: 'Unfilled posts' },
] as const

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm')}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-5 w-5 md:h-4 md:w-4" />
      {label}
    </label>
  )
}

/** The map with its toggles. `children` is drawn over the map (the reassign card). */
export default function MapPanel({
  map,
  shade,
  onShade,
  showLines,
  onShowLines,
  colorBy,
  onColorBy,
  canColor,
  children,
}: {
  map: TerritoryMapProps
  shade: boolean
  onShade: (v: boolean) => void
  showLines: boolean
  onShowLines: (v: boolean) => void
  colorBy: ColorBy
  onColorBy: (v: ColorBy) => void
  /** False until the hours and guards are there. */
  canColor: boolean
  children: ReactNode
}) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-1">
        <Toggle label="Shade territories" checked={shade} onChange={onShade} />
        <Toggle label="Show lines" checked={showLines} onChange={onShowLines} />
        <fieldset disabled={!canColor} title={canColor ? undefined : 'Available once hours and guards load'} className="flex items-center gap-2 text-sm">
          <span aria-hidden="true">Colour by</span>
          <SegmentedToggle label="Colour the map by" options={COLORS} value={colorBy} onChange={onColorBy} />
        </fieldset>
        {colorBy === 'unfilled' ? (
          <ul aria-label="Pin colours" data-testid="unfilled-legend" className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {UNFILLED_LEGEND.map((e) => (
              <li key={e.bucket} className="flex items-center gap-1">
                <span aria-hidden="true" className="size-3 rounded-full" style={{ backgroundColor: e.color }} />
                {e.label}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {/* `isolate` keeps the map's own layers under menus and dialogs. */}
      <div className="relative isolate h-[46dvh] min-h-[340px] overflow-hidden border-y min-[760px]:h-auto min-[760px]:min-h-0 min-[760px]:flex-1">
        <TerritoryMapDynamic {...map} />
        {children}
      </div>
    </>
  )
}
