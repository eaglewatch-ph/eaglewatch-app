'use client'
import { DENSITY_NOTCHES, clampDensityIndex } from './density'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Map-overlay pin-density slider: 5 notches from Grouped (chunky clusters) to
// All pins (clustering off). A native <input type="range"> gives keyboard
// arrows + role="slider" a11y for free; aria-valuetext announces the notch
// label instead of the bare index.
export function DensityControl({ value, onChange, className = '' }: {
  value: number
  onChange: (i: number) => void
  className?: string
}) {
  const idx = clampDensityIndex(value)
  const notch = DENSITY_NOTCHES[idx]
  return (
    <div className={`rounded-lg border border-gray-300 bg-white/95 shadow-sm px-3 py-2 ${className}`} data-testid="map-density-control">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor="map-density" className="text-[11px] font-medium text-gray-600 select-none">Density</label>
        <span className="text-[11px] font-semibold text-gray-900 select-none" data-testid="map-density-label">{notch.label}</span>
      </div>
      <input
        id="map-density"
        type="range"
        min={0}
        max={DENSITY_NOTCHES.length - 1}
        step={1}
        value={idx}
        onChange={(e) => onChange(Number(e.target.value))}
        // accessible name comes from the <label htmlFor> — an aria-label here
        // would silently override it and diverge from the visible text
        aria-valuetext={notch.label}
        className={cn(TAP_MD, 'mt-1 block w-36 accent-blue-600')}
      />
    </div>
  )
}
export default DensityControl
