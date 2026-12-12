'use client'
import dynamic from 'next/dynamic'
import type { RankedPlacementSite } from '@/lib/placement/types'

const Inner = dynamic(() => import('./PlacementMap').then((m) => m.PlacementMap), {
  ssr: false,
  loading: () => <div className="grid h-full place-items-center text-sm text-gray-500">Loading map…</div>,
})

export interface PlacementMapProps {
  origin: { lat: number; lng: number; label: string } | null
  sites: RankedPlacementSite[]
  selectedId: string | null
  onSelect: (detachmentId: string) => void
  stage: 1 | 2
  /** When set, clicking the map calls this with the clicked coords (pin-to-map mode). */
  onMapClick?: (lat: number, lng: number) => void
  /** Show a "finding…" spinner overlay + pulse the origin pin while a search runs. */
  loading?: boolean
  /** Auto-fit the viewport to the origin + results. Off in pin mode so a click
   *  doesn't yank the map the user just aimed at. Defaults true. */
  autoFit?: boolean
  /** Pin color mode: 'default' = the existing need/screening coloring; 'experience' =
   *  color by crew experience band (site min-tenure/crew-experience map view). Defaults 'default'. */
  colorMode?: 'default' | 'experience'
  /** Crew average-experience band per detachment id, lazily loaded by the caller only
   *  when colorMode is toggled to 'experience' (see loadCrewExperienceBands). */
  experienceBandByDet?: Record<string, string>
}

export function PlacementMapDynamic(props: PlacementMapProps) {
  return <Inner {...props} />
}
