'use client'

// components/guard-guide/GuideSavedLine.tsx
// Under "Last updated" on the online guide home: whether this phone holds a saved offline copy. Opening the guide online is a
// refresh trigger (refreshGuide, then re-read), so the line settles to the truth a moment after the page loads (#2428).
import { useEffect } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { refreshGuide } from '@/lib/offline/guide-store'
import { useSavedGuide } from '@/lib/offline/use-saved-guide'

export function GuideSavedLine() {
  const { saved, reload } = useSavedGuide()
  useEffect(() => {
    let alive = true
    void refreshGuide().then(() => {
      if (alive) reload()
    })
    return () => {
      alive = false
    }
  }, [reload])
  if (saved.state === 'loading') return null
  return (
    <p className="text-xs text-muted-foreground">
      {saved.state === 'valid' ? (
        <>
          Saved for offline · updated <PhtDate ymd={saved.record.guideVersion} />
        </>
      ) : (
        'Not saved for offline yet'
      )}
    </p>
  )
}
