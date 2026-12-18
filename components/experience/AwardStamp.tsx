// components/experience/AwardStamp.tsx
// Shared "who + when (PHT) + optional note" renderer for one milestone-award
// lifecycle transition. Extracted from AwardsWorklistClient's local `Stamp`
// so the Awards worklist and the profile's Service Awards card can't drift
// on PHT formatting.
'use client'

import { PhtDate } from '@/components/datetime/PhtDate'
import type { AwardTransition } from '@/lib/experience/types'

export function AwardStamp({ t }: { t: AwardTransition | null }) {
  if (!t) return <span className="text-muted-foreground">—</span>
  return (
    <div className="space-y-0.5">
      <div className="text-foreground">
        {t.by ?? 'Unknown'} · <PhtDate instant={t.at} month="short" />
      </div>
      {/* The skip reason / batch note is the point of a stamp: it wraps, never cut off. */}
      {t.note && <div className="break-words text-xs text-muted-foreground">{t.note}</div>}
    </div>
  )
}
