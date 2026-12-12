// components/experience/AwardStamp.tsx
// Shared "who + when (PHT) + optional note" renderer for one milestone-award
// lifecycle transition. Extracted from AwardsWorklistClient's local `Stamp`
// so the Awards worklist and the profile's Service Awards card can't drift
// on PHT formatting.
'use client'

import type { AwardTransition } from '@/lib/experience/types'

export function AwardStamp({ t }: { t: AwardTransition | null }) {
  if (!t) return <span className="text-gray-300">—</span>
  return (
    <div className="space-y-0.5">
      <div className="text-gray-600">
        {t.by ?? 'Unknown'} ·{' '}
        {new Date(t.at).toLocaleDateString('en-PH', {
          timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
        })}
      </div>
      {t.note && (
        <div className="max-w-56 truncate text-xs text-gray-400" title={t.note}>
          {t.note}
        </div>
      )}
    </div>
  )
}
