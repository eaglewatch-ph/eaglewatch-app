// components/dashboard/launchpad/QuickActionRow.tsx
'use client'

import Link from 'next/link'
import { QUICK_ACTIONS } from '@/lib/dashboard/launchpad/items'
import { filterByAccess } from '@/lib/dashboard/launchpad/access'
import type { AdminAccess } from '@/lib/dashboard/launchpad/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Props {
  access: AdminAccess
}

export default function QuickActionRow({ access }: Props) {
  const visible = filterByAccess(QUICK_ACTIONS, access)

  if (visible.length === 0) {
    return (
      <div className="text-sm text-slate-500 italic px-2 py-3">
        No quick actions available for your role. Talk to the Owner to add classifications.
      </div>
    )
  }

  return (
    <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-7">
      {visible.map(item => (
        <Link
          key={item.key}
          href={item.href ?? '#'}
          className={`flex flex-col items-center gap-1 rounded-lg border bg-white px-2 py-3 text-center text-slate-800 transition hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${item.borderClass}`}
        >
          <span className="text-lg" aria-hidden>{item.icon}</span>
          <span className="line-clamp-2 text-xs font-medium">{item.label}</span>
          <span className="text-[10px] text-slate-400">{item.kind === 'view' ? 'view' : 'file'}</span>
        </Link>
      ))}
    </div>
  )
}
