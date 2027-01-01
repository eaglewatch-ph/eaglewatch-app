'use client'

// Where to start when no detachment was chosen.

import { useRouter } from 'next/navigation'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'

export default function PickDetachment() {
  const router = useRouter()
  return (
    <DetachmentPicker name="detachment" placeholder="Search detachment by name…"
      onChange={(d) => { if (d) router.replace(promotionOrderPaths.make([d.id])) }} />
  )
}
