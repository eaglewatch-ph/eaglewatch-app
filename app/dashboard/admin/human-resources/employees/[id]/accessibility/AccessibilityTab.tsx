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
import { StatusChip } from '@/components/ui/status-chip'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { getRequestNow } from '@/lib/datetime/request-now'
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
  statusFailed = false,
}: {
  lastAt: string | null
  reportCount: number
  guardCode: string | null
  travel: TravelSummary | null
  /** The supervisor address checks of this guard (who decided, how, when), newest first; null = the read failed. No address or note in it. */
  addressHistory: HistoryEvent[] | null
  /** The confirmation date or the report count could not be read: an alert replaces them (never "Never", "Overdue" or a count of 0). */
  statusFailed?: boolean
}) {
  const overdue = isOverdue(lastAt, getRequestNow())
  const body = (
    <div className="space-y-4">
      {statusFailed ? (
        <LoadFailedAlert what="the accessibility status" />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-muted-foreground">Last confirmation:</span>
          <span className="text-sm font-medium">{lastAt ? <PhtDate instant={lastAt} /> : 'Never'}</span>
          {overdue ? <StatusChip tone="warning">Overdue</StatusChip> : <StatusChip tone="success">Up to date</StatusChip>}
        </div>
      )}

      {travel && (
        <div className="rounded border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-muted-foreground">Travel grade:</span>
            <GradeChip grade={travel.grade} />
            <VerificationBadge state={travel.verification} detail={travel.verificationDetail} />
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground tabular-nums">
            Claimed {travel.claimRaw ? `“${travel.claimRaw}”` : '—'}
            {travel.claimedMinutes !== null ? ` (${formatMinutes(travel.claimedMinutes)})` : ''}
            {' · '}
            Estimated {travel.km === null ? 'no coordinates' : `${travel.km} km / ${formatMinutes(travel.computedMinutes)}`}
          </p>
          {guardCode && (
            <Link
              href={`/dashboard/admin/deployment/accessibility?tab=travel&q=${encodeURIComponent(guardCode)}`}
              className={cn(TAP_MD, 'mt-1.5 inline-block text-sm text-link hover:underline')}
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
          className={cn(TAP_MD, 'inline-flex items-center text-sm text-link hover:underline')}
        >
          View all submissions →
        </Link>
      )}
    </div>
  )
  // The shell's heading carries the report count: with the count unknown the heading goes without it.
  if (statusFailed) {
    return (
      <div className="space-y-4">
        <h3 className="text-sm font-medium text-foreground">Accessibility</h3>
        {body}
      </div>
    )
  }
  return (
    <RecordTabShell title="Accessibility" slug="accessibility" count={reportCount} canEdit={false}>
      {body}
    </RecordTabShell>
  )
}
