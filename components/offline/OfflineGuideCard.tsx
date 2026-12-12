'use client'

// components/offline/OfflineGuideCard.tsx
// The offline hub's link into the saved Guard Guide (#2428). Hidden unless a valid, admitted copy exists, so the hub never links
// into an empty shell. Admission is useSavedGuide's (cookie names the owner, session not lost, under 30 days).
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatSavedAgo } from '@/lib/offline/relative-time'
import { useSavedGuide } from '@/lib/offline/use-saved-guide'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function OfflineGuideCard() {
  const { saved, now } = useSavedGuide()
  if (saved.state !== 'valid') return null
  const { record } = saved
  return (
    <a
      href="/offline/guide"
      className={`block rounded-xl border border-border bg-white p-4 active:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${TAP_ALWAYS}`}
    >
      <span className="block text-sm font-semibold text-foreground">Guard Guide</span>
      <span className="mt-0.5 block text-xs text-muted-foreground">
        Updated <PhtDate ymd={record.guideVersion} /> · saved {formatSavedAgo(record.savedAt, now)}
      </span>
    </a>
  )
}
