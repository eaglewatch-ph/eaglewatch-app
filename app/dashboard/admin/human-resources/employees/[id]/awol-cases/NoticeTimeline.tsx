// Per-letter AWOL history for the employee profile: each notice with its
// literal delivery pill and PDF link, nested re-mail cycles (bounce → re-mail),
// and the write-off (acknowledged) audit trail.
import { noticeOrdinal, type NoticeHistory } from '@/lib/awol/profile-history'
import NoticePdfLink from './NoticePdfLink'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'

// date columns (date_sent, returned_at, remailed_at) are date-only keys; resolved_at is a timestamptz and shows its Manila day.
function day(d: string | null | undefined): React.ReactNode {
  return d ? <PhtDate ymd={d} /> : '—'
}

function DeliveryPill({ status }: { status: string }) {
  const tone: StatusTone = status === 'returned' ? 'danger' : status === 'delivered' ? 'success' : 'neutral'
  return <StatusChip tone={tone} className="ml-1">{status}</StatusChip>
}

export default function NoticeTimeline({
  notices,
  resolverNames,
  canViewLetters,
}: {
  notices: NoticeHistory[]
  resolverNames: Record<string, string>
  canViewLetters: boolean
}) {
  if (notices.length === 0) return null
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground mb-1">Letters</p>
      <ul className="space-y-2">
        {notices.map((n) => (
          <li key={n.sequence} className="text-sm text-foreground">
            <div>
              <span className="font-medium">{noticeOrdinal(n.sequence)}</span>
              {' · '}sent {day(n.dateSent)}
              {n.registryReceiptNo ? ` · RR ${n.registryReceiptNo}` : ''}
              {n.deliveryStatus && <DeliveryPill status={n.deliveryStatus} />}
              {canViewLetters && n.pdfPath && <NoticePdfLink path={n.pdfPath} kind="letter" label="View letter" />}
            </div>

            {(n.deliveryStatus === 'returned' || n.cycles.length > 0 || n.resolution) && (
              <ul className="ml-4 mt-1 space-y-0.5 border-l border-border pl-3 text-sm text-muted-foreground">
                {n.returnedAt && (
                  <li>
                    ↳ bounced {day(n.returnedAt)}
                    {n.returnedReason ? ` — “${n.returnedReason}”` : ''}
                    {n.addressSnapshot ? ` · to: ${n.addressSnapshot}` : ''}
                  </li>
                )}
                {n.cycles.map((cyc) => (
                  <li key={cyc.id}>
                    {cyc.remailedAt ? <>↳ re-mailed {day(cyc.remailedAt)}</> : '↳ re-mail queued'}
                    {cyc.registryReceiptNo ? ` · RR ${cyc.registryReceiptNo}` : ''}
                    {cyc.addressSnapshot ? ` · to: ${cyc.addressSnapshot}` : ''}
                    {canViewLetters && cyc.pdfPath && (
                      <NoticePdfLink path={cyc.pdfPath} kind="letter" label="View re-mail" />
                    )}
                  </li>
                ))}
                {n.resolution === 'acknowledged' && (
                  <li>
                    ↳ written off {n.resolvedAt ? <PhtDate instant={n.resolvedAt} /> : '—'}
                    {n.resolvedBy && resolverNames[n.resolvedBy] ? ` by ${resolverNames[n.resolvedBy]}` : ''}
                    {n.resolutionNote ? ` — “${n.resolutionNote}”` : ''}
                  </li>
                )}
              </ul>
            )}

            {n.proofPath && (
              <div className="mt-0.5 text-sm">
                <span className="text-success-fg" title="Post-office proof on file">
                  Proof of mailing ✓
                </span>
                {canViewLetters && <NoticePdfLink path={n.proofPath} kind="proof" label="View proof" />}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
