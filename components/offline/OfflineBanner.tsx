'use client'
import { useOnlineStatus } from '@/lib/offline/use-online-status'

export function OfflineBanner() {
  const online = useOnlineStatus()
  if (online) return null
  return (
    <div role="status" className="sticky top-0 z-50 bg-amber-500 px-4 py-1.5 text-center text-xs font-medium text-white">
      You&rsquo;re offline — changes may not save until you reconnect.
    </div>
  )
}
