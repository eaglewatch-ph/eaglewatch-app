'use client'
import { useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// One-time banner after creating a detachment. Reads the just-created row's own
// geocode result (no state passed in the URL) so the message is always honest.
export function CreatedGeocodeBanner({
  precision, stale, hasCoords,
}: {
  precision: string | null
  stale: boolean
  hasCoords: boolean
}) {
  const [show, setShow] = useState(true)
  if (!show) return null

  const mapped = hasCoords && !stale && (precision === 'rooftop' || precision === 'range')
  const approx = hasCoords && !stale && precision === 'approximate'
  const tone = mapped
    ? 'bg-green-50 border-green-200 text-green-800'
    : 'bg-amber-50 border-amber-200 text-amber-800'
  const msg = mapped
    ? `Detachment created and mapped (${precision}).`
    : approx
      ? 'Detachment created — mapped approximately (city-level). Check the pin on the Basic Info tab.'
      : 'Detachment created, but it couldn’t be mapped automatically. Add an address / coordinates on the Basic Info tab.'

  return (
    <div className={`mb-4 rounded-md border px-4 py-3 text-sm ${tone}`} role="status">
      {msg}
      <button type="button" onClick={() => setShow(false)} className={cn(TAP_MD, 'ml-2 underline font-medium')}>
        Dismiss
      </button>
    </div>
  )
}
