// The held list's body (reason chips, "Fix store links", the table, the pager), shared by the SA page and the admin Held tab.
// `basePath` is the route the viewer is on, so every chip and pager link stays there (an admin never bounces to the SA page).
import Link from 'next/link'
import { HOLD_REASONS } from '@/lib/mcdo-form/types'
import { HOLD_REASON_LABELS } from '@/components/reports/McdoSendChip'
import McdoUrlPager from '@/components/reports/McdoUrlPager'
import { heldHref } from '@/lib/mcdo-form/routes'
import { cn } from '@/lib/utils'
import HeldClient from './HeldClient'
import type { HeldPageData } from './load-held'

const FIX_STORE_LINKS_HREF = '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile?held=1'

const CHIP = 'inline-flex items-center rounded-full border px-3 py-1 outline-none focus-visible:ring-2 focus-visible:ring-blue-500'

export default function HeldView({ data, basePath, isAdmin, canEdit }: { data: HeldPageData; basePath: string; isAdmin: boolean; canEdit: boolean }) {
  const { reason, counts } = data
  const showFix = reason === 'no_store_link' || (!reason && (counts.no_store_link ?? 0) > 0)
  return (
    <div className="space-y-4">
      <nav aria-label="Filter by reason" className="flex flex-wrap gap-2 text-xs">
        <Link href={heldHref(basePath, null)} aria-current={!reason ? 'true' : undefined} className={cn(CHIP, !reason ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50')}>
          All ({data.allCount})
        </Link>
        {HOLD_REASONS.filter((r) => (counts[r] ?? 0) > 0 || r === reason).map((r) => (
          <Link key={r} href={heldHref(basePath, r)} aria-current={reason === r ? 'true' : undefined} className={cn(CHIP, reason === r ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50')}>
            {HOLD_REASON_LABELS[r]} ({counts[r] ?? 0})
          </Link>
        ))}
      </nav>
      {showFix && (
        <p className="text-sm">
          <Link className="font-medium text-blue-700 underline" href={FIX_STORE_LINKS_HREF}>Fix store links</Link>
          <span className="text-gray-500"> — link each post to its McDo store; held reports are released as soon as the link is saved.</span>
        </p>
      )}
      {/* keyed by filter + page: the client list paints from its own state, which must reset when the server sends new rows */}
      <HeldClient key={`${reason ?? 'all'}:${data.page}`} rows={data.rows} groups={data.groups} isAdmin={isAdmin} canEdit={canEdit} canConfirm={data.groups.length > 0} />
      {data.total > 0 && (
        <div className="overflow-hidden rounded-lg border border-gray-200">
          <McdoUrlPager page={data.page} perPage={data.pageSize} total={data.total} basePath={basePath} params={{ reason }} />
        </div>
      )}
    </div>
  )
}
