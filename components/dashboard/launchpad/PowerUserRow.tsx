// components/dashboard/launchpad/PowerUserRow.tsx
'use client'

import { useState } from 'react'
import Link from 'next/link'
import { POWER_USER } from '@/lib/dashboard/launchpad/items'
import { filterByAccess } from '@/lib/dashboard/launchpad/access'
import { LazyDialog } from '@/components/ui/lazy-dialog'
import type { AdminAccess } from '@/lib/dashboard/launchpad/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// The broadcast modal (Radix AlertDialog) is code-split: this row renders on the
// admin landing page, and a static import put Radix in its First Load JS. Do NOT
// import BroadcastAnnouncementModal statically here — a test guards it.
const loadBroadcast = () => import('./BroadcastAnnouncementModal')

interface Props {
  access: AdminAccess
}

export default function PowerUserRow({ access }: Props) {
  const visible = filterByAccess(POWER_USER, access)
  const [broadcastOpen, setBroadcastOpen] = useState(false)

  if (visible.length === 0) return null

  return (
    <div className="flex flex-col gap-1.5">
      {visible.map(item => {
        const affordance = item.kind === 'modal' ? '⊕' : '↗'

        if (item.kind === 'modal') {
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setBroadcastOpen(true)}
              className={`flex items-center justify-between gap-2 rounded-md border border-dashed bg-white px-3 py-2 text-left text-xs text-slate-800 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${item.borderClass}`}
            >
              <span className="flex items-center gap-2">
                <span aria-hidden>{item.icon}</span>
                <span>{item.label}</span>
              </span>
              <span aria-hidden className="text-slate-400">{affordance}</span>
            </button>
          )
        }

        return (
          <Link
            key={item.key}
            href={item.href ?? '#'}
            className={`flex items-center justify-between gap-2 rounded-md border border-dashed bg-white px-3 py-2 text-xs text-slate-800 transition hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${item.borderClass}`}
          >
            <span className="flex items-center gap-2">
              <span aria-hidden>{item.icon}</span>
              <span>{item.label}</span>
            </span>
            <span aria-hidden className="text-slate-400">{affordance}</span>
          </Link>
        )
      })}

      <LazyDialog
        open={broadcastOpen}
        load={loadBroadcast}
        role="alertdialog"
        label="Broadcast Announcement"
        onDismiss={() => setBroadcastOpen(false)}
        renderProps={({ restoreFocus }) => ({
          open: broadcastOpen, onOpenChange: setBroadcastOpen,
          onCloseAutoFocus: (e: Event) => { e.preventDefault(); restoreFocus() },
        })}
      />
    </div>
  )
}
