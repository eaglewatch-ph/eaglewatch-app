// app/dashboard/admin/human-resources/employees/[id]/accessibility/AccessibilityTab.tsx
import Link from 'next/link'
import RecordTabShell from '../_shared/RecordTabShell'
import { isOverdue } from '@/lib/accessibility/overdue'
import { formatMinutes, type TravelGrade } from '@/lib/accessibility/travel-bands'
import type { GradeSource, VerificationState } from '@/lib/accessibility/travel-verify'
import { GradeChip, VerificationBadge } from '@/app/dashboard/admin/deployment/accessibility/travel-columns'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PhtDate } from '@/components/datetime/PhtDate'
import { historyLine, type HistoryEvent } from '@/lib/accessibility/address-check/status'

export type TravelSummary = {
  grade: TravelGrade | null
  gradeSource: GradeSource
  claimRaw: string | null
  claimedMinutes: number | null
  km: number | null
  computedMinutes: number | null
  verification: VerificationState
  verificationDetail: string
}

export default function AccessibilityTab({
  lastAt,
  reportCount,
  guardCode,
  travel,
  addressHistory,
}: {
  lastAt: string | null
  reportCount: number
  guardCode: string | null
  travel: TravelSummary | null
  /** The supervisor address checks of this guard (who decided, how, when), newest first; null = the read failed. No address or note in it. */
  addressHistory: HistoryEvent[] | null
}) {
  const overdue = isOverdue(lastAt, Date.now())
  const fmt = lastAt
    ? new Date(lastAt).toLocaleDateString('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' })
    : 'Never'
  return (
    <RecordTabShell title="Accessibility" slug="accessibility" count={reportCount} canEdit={false}>
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <span className="text-sm text-gray-600">Last confirmation:</span>
          <span className="text-sm font-medium">{fmt}</span>
          <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${overdue ? 'bg-amber-100 text-amber-800' : 'bg-green-100 text-green-800'}`}>
            {overdue ? 'Overdue' : 'Up to date'}
          </span>
        </div>

        {travel && (
          <div className="rounded border border-gray-200 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-gray-600">Travel grade:</span>
              <GradeChip grade={travel.grade} />
              <VerificationBadge state={travel.verification} detail={travel.verificationDetail} />
            </div>
            <p className="mt-1.5 text-xs text-gray-500 tabular-nums">
              Claimed {travel.claimRaw ? `“${travel.claimRaw}”` : '—'}
              {travel.claimedMinutes !== null ? ` (${formatMinutes(travel.claimedMinutes)})` : ''}
              {' · '}
              Estimated {travel.km === null ? 'no coordinates' : `${travel.km} km / ${formatMinutes(travel.computedMinutes)}`}
            </p>
            {guardCode && (
              <Link
                href={`/dashboard/admin/deployment/accessibility?tab=travel&q=${encodeURIComponent(guardCode)}`}
                className={cn(TAP_MD, 'mt-1.5 inline-block text-sm text-blue-600 hover:underline')}
              >
                Open in Travel grades →
              </Link>
            )}
          </div>
        )}

        <div className="rounded border p-3">
          <p className="text-sm font-medium">Address checks</p>
          {addressHistory === null && <p className="mt-1 text-sm text-danger-fg" role="alert">Couldn&apos;t load the address checks.</p>}
          {addressHistory !== null && addressHistory.length === 0 && <p className="mt-1 text-sm text-muted-foreground">No address checks yet.</p>}
          {addressHistory !== null && addressHistory.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-sm">
              {addressHistory.map((e) => (
                <li key={e.id} className="break-words"><span className="text-muted-foreground"><PhtDate instant={e.at} /></span> · {historyLine(e)}</li>
              ))}
            </ul>
          )}
        </div>

        {guardCode && (
          <Link
            href={`/dashboard/admin/deployment/accessibility?tab=submissions&q=${encodeURIComponent(guardCode)}`}
            className={cn(TAP_MD, 'inline-flex items-center text-sm text-blue-600 hover:underline')}
          >
            View all submissions →
          </Link>
        )}
      </div>
    </RecordTabShell>
  )
}
