'use client'
import dynamic from 'next/dynamic'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import type { LensKey } from './lens-registry'
import type { TroubleAccess } from '@/lib/trouble/types'

const Inner = dynamic(() => import('./DetachmentMapView'), {
  ssr: false,
  loading: () => <div className="p-6 text-sm text-gray-500">Loading map…</div>,
})

export function MapViewDynamic(props: {
  serializedFilter: SerializedFilter
  canEdit: boolean
  canRoster?: boolean
  canFileMovement?: boolean
  accessibleLenses: { key: LensKey; label: string }[]
  heatSections: string[]
  troubleAccess?: TroubleAccess
  pinsReloadSignal?: number
}) {
  return <Inner {...props} />
}
export default MapViewDynamic
