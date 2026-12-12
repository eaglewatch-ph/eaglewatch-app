'use client'

import { useEffect, useState } from 'react'
import { draftKey, readDraft, subscribeDraftChange } from '@/lib/forms/draft-storage'
import type { InspectionShift } from '@/lib/post-inspections/types'

export default function FilingDraftChip({
  userId, detachmentId, postId, shift,
}: {
  userId: string
  detachmentId: string
  postId: string
  shift: InspectionShift
}) {
  const key = draftKey('post-inspection', userId, `${detachmentId}:${postId}:${shift}`)
  const [has, setHas] = useState(false)
  useEffect(() => {
    const check = () => setHas(readDraft(key) !== null)
    check()
    const unsub = subscribeDraftChange(check)
    window.addEventListener('storage', check)
    window.addEventListener('pageshow', check)
    return () => { unsub(); window.removeEventListener('storage', check); window.removeEventListener('pageshow', check) }
  }, [key])
  if (!has) return null
  return (
    <span className="inline-flex items-center rounded-full bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
      Draft
    </span>
  )
}
