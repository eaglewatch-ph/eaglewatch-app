// app/dashboard/admin/clients/detachments/[id]/PinDetachmentButton.tsx
//
// Star toggle for the "My Sites" feature. Lives next to the detachment
// detail page h1 and writes through pin/unpinDetachment in
// lib/dashboard/actions/my-sites.ts.
//
// V3 Admin Dashboard Phase 2, Batch 2B.

'use client'

import { useEffect, useState, useTransition } from 'react'
import { pinDetachment, unpinDetachment } from '@/lib/dashboard/actions/my-sites'
import { dispatchPinsChanged, onPinsChanged } from '@/lib/dashboard/pins-event'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  detachmentId: string
  initialPinned: boolean
}

export default function PinDetachmentButton({ detachmentId, initialPinned }: Props) {
  const [pinned, setPinned] = useState(initialPinned)
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  // Another surface (the Cmd-K palette's unpin, a second copy of this button)
  // changed this site's pin: the state is seeded from initialPinned and never
  // re-synced, so listen or the star goes stale.
  useEffect(
    () => onPinsChanged((detail) => {
      if (detail.id === detachmentId) setPinned(detail.pinned)
    }),
    [detachmentId],
  )

  function toggle() {
    setError(null)
    const next = !pinned
    const action = pinned ? unpinDetachment : pinDetachment
    startTransition(async () => {
      const result = await action(detachmentId)
      if ('ok' in result && result.ok) {
        setPinned(next)
        // Tell the palette's cached Pinned list and the detachments map's
        // cached My-Sites rows. Success only — never on the error path.
        dispatchPinsChanged({ id: detachmentId, pinned: next })
      } else if ('error' in result) {
        setError(result.error)
      }
    })
  }

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={pending}
      aria-label={pinned ? 'Unpin this site from My Sites' : 'Pin this site to My Sites'}
      title={error ?? (pinned ? 'Pinned — click to unpin' : 'Pin to My Sites')}
      className={cn(
        TAP_MD,
        'inline-flex items-center gap-1 rounded px-2 py-1 text-sm transition disabled:opacity-50',
        pinned
          ? 'text-amber-500 hover:text-amber-600'
          : 'text-slate-400 hover:text-amber-500'
      )}
    >
      <span aria-hidden>{pinned ? '★' : '☆'}</span>
      {pinned ? 'Pinned' : 'Pin'}
    </button>
  )
}
