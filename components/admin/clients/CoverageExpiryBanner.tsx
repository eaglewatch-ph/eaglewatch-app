'use client'
// components/admin/clients/CoverageExpiryBanner.tsx
//
// Shows when any active DAR supervisor coverage for this detachment expires
// in the next 7 days. Nudges admins to renew before the supervisor drops off
// and DAR filing breaks silently.

import { AlertTriangle } from 'lucide-react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type ExpiringCoverage = {
  id: string
  covering_name: string | null
  covering_until: string
  days_remaining: number
}

export function CoverageExpiryBanner({
  expiring,
  detachmentId,
}: {
  expiring: ExpiringCoverage[]
  detachmentId: string
}) {
  if (expiring.length === 0) return null
  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 px-4 py-3">
      <div className="flex items-start gap-2">
        <AlertTriangle className="h-4 w-4 text-amber-700 flex-shrink-0 mt-0.5" />
        <div className="flex-1 text-sm">
          <p className="font-medium text-amber-900">
            {expiring.length === 1
              ? '1 supervisor coverage expires soon'
              : `${expiring.length} supervisor coverages expire soon`}
          </p>
          <ul className="mt-1 space-y-0.5 text-xs text-amber-800">
            {expiring.map((c) => (
              <li key={c.id}>
                <span className="font-medium">{c.covering_name ?? '(unknown)'}</span>
                {' '}— ends {c.covering_until}
                {' '}({c.days_remaining === 0 ? 'today' : `in ${c.days_remaining}d`})
              </li>
            ))}
          </ul>
          <Link
            href={`/dashboard/admin/clients/detachments/${detachmentId}?tab=supervisors`}
            className={cn('mt-2 inline-block text-xs underline text-amber-900', TAP_MD)}
          >
            Review &amp; renew →
          </Link>
        </div>
      </div>
    </div>
  )
}
