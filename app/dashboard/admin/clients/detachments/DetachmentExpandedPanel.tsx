'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getDetachmentPanelData, type DetachmentPanelData } from './panel-data'
import { GuardsTodayCard, AuthorizedHeadcountCard } from './detachment-stat-cards'
import { headcountCardPropsFrom } from './panel-data-helpers'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { ContactsStrip } from './DetachmentContactsStrip'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

function Skeleton() {
  return (
    <div className="animate-pulse space-y-3 p-4">
      <div className="h-12 bg-gray-100 rounded" />
      <div className="grid grid-cols-3 gap-4">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-16 bg-gray-100 rounded" />
        ))}
      </div>
      <div className="h-24 bg-gray-100 rounded" />
    </div>
  )
}

function StatusDot({ status }: { status: 'pending' | 'flagged' | 'needs_review' }) {
  const cls = status === 'flagged' ? 'bg-red-500' : status === 'needs_review' ? 'bg-orange-400' : 'bg-yellow-400'
  return <span className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${cls}`} />
}

function badgeTone(pending: number, flagged: number): string {
  if (flagged > 0) return 'bg-red-100 text-red-700'
  if (pending > 0) return 'bg-yellow-100 text-yellow-700'
  return 'bg-gray-100 text-gray-500'
}

function badgeCount(pending: number, flagged: number): number {
  return pending + flagged
}


export default function DetachmentExpandedPanel({ id, name }: { id: string; name: string }) {
  const [data, setData] = useState<DetachmentPanelData | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    // Opens on page load via ?row=: not before the page has finished streaming
    // in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? undefined : getDetachmentPanelData(id)))
      .then((d) => { if (!cancelled && d !== undefined) { setData(d); setLoading(false) } })
      .catch(() => { if (!cancelled) { setData(null); setLoading(false) } })
    return () => { cancelled = true }
  }, [id, reloadKey])

  if (loading) return <Skeleton />
  if (!data) return <p className="p-4 text-sm text-gray-400">Failed to load panel data.</p>

  const headcountCard = headcountCardPropsFrom({ ...data, name })
  const totalMovements = data.pendingMovements + data.flaggedMovements
  const movBadgeTone = badgeTone(data.pendingMovements, data.flaggedMovements)
  const reqBadgeTone = data.pendingRequests > 0 ? 'bg-yellow-100 text-yellow-700' : 'bg-gray-100 text-gray-500'
  const allClear =
    data.pendingMovements === 0 && data.flaggedMovements === 0 && data.pendingRequests === 0 && data.openIas === 0

  return (
    <div className="border-t border-gray-100 bg-gray-50 px-4 py-4 space-y-4">
      <ContactsStrip id={id} contacts={data.contacts} onRetry={() => setReloadKey((k) => k + 1)} />

      {/* Three-column stat grid */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {/* Guards today */}
        <GuardsTodayCard rosterCounts={data.rosterCounts} thisDetachmentOnly={headcountCard.poolLabel != null} />

        {/* Authorized headcount */}
        <AuthorizedHeadcountCard {...headcountCard} />

        {/* Needs attention */}
        <div className={`rounded-lg border p-3 ${allClear ? 'bg-green-50 border-green-200' : 'bg-amber-50 border-amber-200'}`}>
          <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-2">Needs attention</p>
          {allClear ? (
            <p className="text-sm font-medium text-green-700">✓ All clear</p>
          ) : (
            <ul className="space-y-0.5 text-sm text-amber-800">
              {data.pendingMovements > 0 && <li>{data.pendingMovements} pending movement{data.pendingMovements !== 1 ? 's' : ''}</li>}
              {data.flaggedMovements > 0 && <li className="text-red-700">{data.flaggedMovements} flagged movement{data.flaggedMovements !== 1 ? 's' : ''}</li>}
              {data.pendingRequests > 0 && <li>{data.pendingRequests} pending request{data.pendingRequests !== 1 ? 's' : ''}</li>}
              {data.openIas > 0 && <li className="text-red-700">{data.openIas} open discipline case{data.openIas !== 1 ? 's' : ''}</li>}
            </ul>
          )}
        </div>
      </div>

      {/* Pending items preview */}
      {data.pendingItems.length > 0 && (
        <div className="bg-white rounded-lg border border-gray-200 p-3">
          <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-2">Recent pending</p>
          <ul className="space-y-1.5">
            {data.pendingItems.map((item) => (
              <li key={item.id} className="flex items-center gap-2 text-sm">
                <StatusDot status={item.status} />
                <span className="font-medium text-gray-800">{item.guardName}</span>
                <span className="text-gray-500">·</span>
                <span className="text-gray-600">{item.movementType}</span>
                <span className="ml-auto text-[11px] text-gray-400 whitespace-nowrap">
                  <PhtDateTime value={item.createdAt} preset="monthDay" />
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2">
        <Link
          href={`/dashboard/admin/deployment/guard-movement?det=${id}`}
          className={cn(TAP_MD, `inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${movBadgeTone}`)}
        >
          Movements
          <span className={`rounded-full px-1.5 text-xs font-bold ${movBadgeTone}`}>
            {badgeCount(data.pendingMovements, data.flaggedMovements)}
          </span>
          →
        </Link>
        <Link
          href={`/dashboard/admin/deployment/guard-request?det=${id}`}
          className={cn(TAP_MD, `inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${reqBadgeTone}`)}
        >
          Guard Requests
          <span className={`rounded-full px-1.5 text-xs font-bold ${reqBadgeTone}`}>
            {data.pendingRequests}
          </span>
          →
        </Link>
        <span className="ml-auto text-[11px] text-gray-400">Edit / IDOF / Delete → Actions ▾ on the row</span>
      </div>
    </div>
  )
}
