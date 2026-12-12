'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { findDuplicateAugmentation, type DuplicateAugmentationMatch } from '@/lib/augmentation/duplicate'

// Client-side probe mirroring findDuplicateAugmentation (lib/augmentation/duplicate.ts):
// matches on (augmenting_guard_id, detachment_id) with an overlapping date
// range, surfacing a warning while the supervisor is still filling the form
// so they catch the duplicate before submitting.

export default function DuplicateAugmentationWarning({
  augmentingGuardId,
  detachmentId,
  startDate,
  endDate,
}: {
  augmentingGuardId?: string | null
  detachmentId?: string | null
  startDate?: string | null
  endDate?: string | null
}) {
  const [match, setMatch] = useState<DuplicateAugmentationMatch | null>(null)

  useEffect(() => {
    if (!augmentingGuardId || !detachmentId || !startDate) {
      setMatch(null)
      return
    }
    let cancelled = false
    // Debounce so date-picker keystrokes don't fire a query per character.
    const timer = setTimeout(async () => {
      const supabase = createClient()
      const found = await findDuplicateAugmentation(supabase, {
        augmentingGuardId,
        detachmentId,
        startDate,
        endDate,
      })
      if (cancelled) return
      setMatch(found)
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [augmentingGuardId, detachmentId, startDate, endDate])

  if (!match) return null
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 flex items-start gap-2">
      <span aria-hidden className="text-base leading-none">⚠</span>
      <div className="flex-1">
        <div className="font-medium">
          Possible duplicate — an augmentation already exists for this guard at this
          site from {match.report_date} to {match.end_date}.
        </div>
        <div className="mt-1 text-xs">
          <Link
            href="/dashboard/supervisors-portal/daily-reports"
            target="_blank"
            className="text-amber-800 underline hover:text-amber-900"
          >
            View existing reports ↗
          </Link>
          <span className="ml-2 text-amber-700">Check before submitting to avoid overlapping augmentation.</span>
        </div>
      </div>
    </div>
  )
}
