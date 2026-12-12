// components/dashboard/OwnerAnnouncementBar.tsx
'use client'
import { useState, useTransition } from 'react'
import { dismissAnnouncement } from '@/lib/dashboard/owner-announcements'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type OwnerAnnouncementBarProps = {
  id: string
  message: string
  createdAtLabel: string
}

export function OwnerAnnouncementBar({ id, message, createdAtLabel }: OwnerAnnouncementBarProps) {
  const [dismissed, setDismissed] = useState(false)
  const [, startTransition] = useTransition()
  if (dismissed) return null

  function dismiss() {
    setDismissed(true)
    startTransition(async () => {
      const result = await dismissAnnouncement(id)
      if ('error' in result) {
        setDismissed(false)
        // Phase 1: no toast system yet; the bar reappearing is the only signal.
        // Phase 2+ can wire this into a toast/sonner when one ships.
      }
    })
  }

  return (
    <div className="flex items-center gap-3 px-3.5 py-2.5 bg-gradient-to-r from-amber-50 to-yellow-50 border border-amber-200 rounded-lg mb-3 text-sm text-amber-900">
      <span aria-hidden="true">📢</span>
      <span className="flex-1">
        <strong>Announcement</strong> · {message}{' '}
        <span className="text-amber-700 text-xs">— {createdAtLabel}</span>
      </span>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss announcement"
        className={cn('text-amber-800 text-xs hover:text-amber-900', TAP_MD)}
      >
        Dismiss ×
      </button>
    </div>
  )
}
