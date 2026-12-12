'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { excludeSystemFiledAos } from '@/lib/movements/system-filed'
import { DUPLICATE_IGNORED_REVIEW_STATUSES_FILTER } from '@/lib/movements/duplicate'

// Client-side mirror of findDuplicateMovement (lib/movements/duplicate.ts):
// matches on (guard_id, movement_type, effective_date, detachment_id) and
// surfaces a warning while the form is still being filled, so supervisors
// catch duplicates before typing the whole form just to be auto-flagged. A cancelled or
// withdrawn record is void and never matches (same list as the server check), so the
// "Filing again will auto-flag" warning is only shown when that is true.

type Match = {
  id: string
  effective_date: string
  review_status: 'pending' | 'acknowledged' | 'flagged' | string
}

export default function DuplicateMovementWarning({
  guardId,
  movementType,
  effectiveDate,
  detachmentId,
}: {
  guardId: string | null | undefined
  movementType: string | null | undefined
  effectiveDate: string | null | undefined
  detachmentId: string | null | undefined
}) {
  const [match, setMatch] = useState<Match | null>(null)

  useEffect(() => {
    if (!guardId || !movementType || !effectiveDate || !detachmentId) {
      setMatch(null)
      return
    }
    let cancelled = false
    // Debounce so date-picker keystrokes don't fire a query per character.
    const timer = setTimeout(async () => {
      const supabase = createClient()
      // Same exclusion as the server check: a system-filed AO/borrowed row is never "the existing record".
      const { data } = await excludeSystemFiledAos(
        (supabase as any)
          .from('guard_movement_reports')
          .select('id, effective_date, review_status')
          .eq('guard_id', guardId)
          .eq('movement_type', movementType)
          .eq('effective_date', effectiveDate)
          .eq('detachment_id', detachmentId)
          .is('duplicate_of', null)
          .not('review_status', 'in', DUPLICATE_IGNORED_REVIEW_STATUSES_FILTER),
      )
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle()
      if (cancelled) return
      setMatch((data as Match | null) ?? null)
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [guardId, movementType, effectiveDate, detachmentId])

  if (!match) return null
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 flex items-start gap-2">
      <span aria-hidden className="text-base leading-none">⚠</span>
      <div className="flex-1">
        <div className="font-medium">
          Possible duplicate — existing record (<span className="uppercase">{match.review_status}</span>) for this guard on {match.effective_date}.
        </div>
        <div className="mt-1 text-xs">
          <Link
            href={`/dashboard/admin/deployment/guard-movement/${match.id}`}
            target="_blank"
            className="text-amber-800 underline hover:text-amber-900"
          >
            View existing record ↗
          </Link>
          <span className="ml-2 text-amber-700">Filing again will auto-flag this submission.</span>
        </div>
      </div>
    </div>
  )
}
