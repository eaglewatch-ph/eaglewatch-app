// components/dashboard/launchpad/BroadcastAnnouncementModal.tsx
'use client'

import { useState, useTransition } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { postOwnerAnnouncement } from '@/lib/dashboard/actions/owner-announcement'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Where focus goes on close (LazyDialog's opener; the button is no Radix trigger). */
  onCloseAutoFocus?: (e: Event) => void
}

export default function BroadcastAnnouncementModal({ open, onOpenChange, onCloseAutoFocus }: Props) {
  const [message, setMessage] = useState('')
  const [active, setActive] = useState(true)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  function handleSubmit() {
    setError(null)
    startTransition(async () => {
      const result = await postOwnerAnnouncement(message, active)
      if ('ok' in result && result.ok) {
        setMessage('')
        setActive(true)
        onOpenChange(false)
      } else {
        setError((result as { error?: string }).error || 'Failed to post.')
      }
    })
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Broadcast Announcement</AlertDialogTitle>
          <AlertDialogDescription>
            Posts a banner visible to all admins. Active admins with the dashboard already open won&apos;t see it until they refresh.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="my-4 space-y-3">
          <textarea
            value={message}
            onChange={(e) => setMessage(e.target.value.slice(0, 280))}
            placeholder="Message (max 280 chars)"
            className="w-full min-h-[100px] rounded border border-slate-300 p-2 text-base md:text-sm focus-visible:ring-2 focus-visible:ring-blue-500"
            disabled={pending}
            autoFocus
          />
          <div className="flex items-center justify-between text-xs text-slate-500">
            <label className={cn('flex items-center gap-2', TAP_MD)}>
              {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
              <input
                type="checkbox"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
                disabled={pending}
              />
              Active (replaces any current banner)
            </label>
            <span>{message.length}/280</span>
          </div>
          {error && (
            <div role="alert" className="rounded bg-rose-50 px-3 py-2 text-sm text-rose-700">
              {error}
            </div>
          )}
        </div>

        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending} className={TAP_MD}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={handleSubmit} disabled={pending || !message.trim()} className={TAP_MD}>
            {pending ? 'Posting…' : 'Post'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
