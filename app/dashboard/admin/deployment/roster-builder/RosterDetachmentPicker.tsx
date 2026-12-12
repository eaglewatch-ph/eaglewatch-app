'use client'
import { useRouter } from 'next/navigation'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'

interface Props {
  currentId?: string
  currentLabel?: string
}

/**
 * Thin client wrapper: wraps DetachmentPicker and navigates to
 * ?detachmentId=<id> when the user picks a detachment.
 */
export function RosterDetachmentPicker({ currentId, currentLabel }: Props) {
  const router = useRouter()

  return (
    <div className="w-full max-w-sm">
      <DetachmentPicker
        name="roster_detachment"
        defaultValue={currentId ?? ''}
        defaultLabel={currentLabel ?? ''}
        placeholder="Search detachment by name…"
        recentKey="roster"
        onChange={(det) => {
          if (det) {
            router.push(`/dashboard/admin/deployment/roster-builder?detachmentId=${det.id}`)
          }
        }}
      />
    </div>
  )
}
