'use client'
// Leaflet needs `window` — must be loaded client-side only.
// Mirrors the MapView.dynamic.tsx pattern for ssr:false dynamic imports.
import dynamic from 'next/dynamic'

const Inner = dynamic(() => import('./CoordinatePickerMini'), {
  ssr: false,
  loading: () => (
    <div className="h-[280px] w-full flex items-center justify-center bg-zinc-50 border border-zinc-200 rounded text-xs text-zinc-400">
      Loading map…
    </div>
  ),
})

export function CoordinatePickerMiniDynamic(props: {
  initialLat?: number | null
  initialLng?: number | null
  onPick: (lat: number, lng: number) => void
}) {
  return <Inner {...props} />
}

export default CoordinatePickerMiniDynamic
