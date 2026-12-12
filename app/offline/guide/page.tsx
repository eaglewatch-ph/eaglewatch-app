'use client'
// The empty, precached shell the service worker serves for the Guard Guide's own URLs when there is no signal (app/sw.ts,
// guideFallbackMatcher). It carries no guide content: the reader fills it from the phone's saved copy (#2428).
import OfflineGuideReader from '@/components/offline/OfflineGuideReader'

export default function OfflineGuidePage() {
  return <OfflineGuideReader />
}
