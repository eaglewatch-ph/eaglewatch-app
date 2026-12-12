// components/dashboard/launchpad/MySitesPanel.tsx
//
// "My Sites" panel — renders the user's pinned detachments as quick-jump
// links. Empty-state guides the user to the star toggle on the detachment
// detail page. Fed by getPinnedDetachments() in LaunchpadShell.
//
// V3 Admin Dashboard Phase 2, Batch 2B.

'use client'

import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface PinnedDetachment {
  id: string
  name: string
}

interface Props {
  pinned: PinnedDetachment[]
}

export default function MySitesPanel({ pinned }: Props) {
  if (pinned.length === 0) {
    return (
      <div className="text-xs text-slate-400 italic px-2 py-3">
        No pinned sites yet. Open any detachment and click ☆ to pin it here.
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-1.5">
      {pinned.map((d) => (
        <Link
          key={d.id}
          href={`/dashboard/admin/clients/detachments/${d.id}`}
          className={cn('flex items-center gap-2 rounded-md bg-white px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500', TAP_MD)}
        >
          <span aria-hidden className="text-amber-500">★</span>
          <span className="truncate font-medium">{d.name}</span>
        </Link>
      ))}
      <Link
        href="/dashboard/admin/clients/detachments?my_sites=1"
        className={cn('inline-flex items-center md:inline text-[11px] text-blue-600 hover:underline px-3 py-1 self-start', TAP_MD)}
      >
        View all My Sites →
      </Link>
    </div>
  )
}
