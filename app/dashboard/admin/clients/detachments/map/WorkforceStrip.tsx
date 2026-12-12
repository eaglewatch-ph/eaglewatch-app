'use client'

import { useEffect, useState } from 'react'
import { WORKFORCE_BUCKETS, BUCKET_META } from '@/lib/map-lenses/buckets'
import type { WorkforceCounts } from '@/lib/map-lenses/types'
import { getWorkforceCountsForDetachment } from './workforce-actions'

export default function WorkforceStrip({ detachmentId }: { detachmentId: string }) {
  const [counts, setCounts] = useState<WorkforceCounts | null>(null)

  useEffect(() => {
    let cancelled = false
    getWorkforceCountsForDetachment(detachmentId).then((result) => {
      if (cancelled) return
      if ('error' in result) return // self-gating: no access → render nothing
      setCounts(result)
    }).catch(() => { /* render nothing on error */ })
    return () => { cancelled = true }
  }, [detachmentId])

  if (!counts) return null

  const chips = WORKFORCE_BUCKETS.filter((b) => counts[b] > 0)
  if (chips.length === 0) return null

  return (
    <div className="flex items-center gap-2 flex-wrap">
      <span className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold shrink-0">
        Workforce
      </span>
      {chips.map((b) => (
        <span
          key={b}
          className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2 py-0.5 text-xs font-medium text-gray-700"
        >
          <span
            className="inline-block h-2 w-2 rounded-full shrink-0"
            style={{ backgroundColor: BUCKET_META[b].color }}
          />
          <span className="tabular-nums">{counts[b]}</span>
          <span className="text-gray-500">{BUCKET_META[b].short}</span>
        </span>
      ))}
    </div>
  )
}
