// Per-letter AWOL history for the employee profile: each notice with its
// literal delivery pill and PDF link, nested re-mail cycles (bounce → re-mail),
// and the write-off (acknowledged) audit trail.
import { noticeOrdinal, type NoticeHistory } from '@/lib/awol/profile-history'
import NoticePdfLink from './NoticePdfLink'

function fmt(d: string | null | undefined): string {
  return d ? d.slice(0, 10) : '—'
}

function DeliveryPill({ status }: { status: string }) {
  const cls =
    status === 'returned'
      ? 'bg-red-100 text-red-700'
      : status === 'delivered'
      ? 'bg-green-100 text-green-700'
      : 'bg-slate-100 text-slate-600'
  return (
    <span className={'ml-1 inline-flex items-center rounded-full px-1.5 py-0.5 text-[11px] font-medium ' + cls}>
      {status}
    </span>
  )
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
      <p className="text-xs font-medium text-gray-500 mb-1">Letters</p>
      <ul className="space-y-2">
        {notices.map((n) => (
          <li key={n.sequence} className="text-sm text-gray-700">
            <div>
              <span className="font-medium">{noticeOrdinal(n.sequence)}</span>
              {' · '}sent {fmt(n.dateSent)}
              {n.registryReceiptNo ? ` · RR ${n.registryReceiptNo}` : ''}
              {n.deliveryStatus && <DeliveryPill status={n.deliveryStatus} />}
              {canViewLetters && n.pdfPath && <NoticePdfLink path={n.pdfPath} kind="letter" label="View letter" />}
            </div>

            {(n.deliveryStatus === 'returned' || n.cycles.length > 0 || n.resolution) && (
              <ul className="ml-4 mt-1 space-y-0.5 border-l border-gray-200 pl-3 text-[13px] text-gray-600">
                {n.returnedAt && (
                  <li>
                    ↳ bounced {fmt(n.returnedAt)}
                    {n.returnedReason ? ` — “${n.returnedReason}”` : ''}
                    {n.addressSnapshot ? ` · to: ${n.addressSnapshot}` : ''}
                  </li>
                )}
                {n.cycles.map((cyc) => (
                  <li key={cyc.id}>
                    {cyc.remailedAt ? `↳ re-mailed ${fmt(cyc.remailedAt)}` : '↳ re-mail queued'}
                    {cyc.registryReceiptNo ? ` · RR ${cyc.registryReceiptNo}` : ''}
                    {cyc.addressSnapshot ? ` · to: ${cyc.addressSnapshot}` : ''}
                    {canViewLetters && cyc.pdfPath && (
                      <NoticePdfLink path={cyc.pdfPath} kind="letter" label="View re-mail" />
                    )}
                  </li>
                ))}
                {n.resolution === 'acknowledged' && (
                  <li>
                    ↳ written off {fmt(n.resolvedAt)}
                    {n.resolvedBy && resolverNames[n.resolvedBy] ? ` by ${resolverNames[n.resolvedBy]}` : ''}
                    {n.resolutionNote ? ` — “${n.resolutionNote}”` : ''}
                  </li>
                )}
              </ul>
            )}

            {n.proofPath && (
              <div className="mt-0.5 text-[13px]">
                <span className="text-green-700" title="Post-office proof on file">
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
