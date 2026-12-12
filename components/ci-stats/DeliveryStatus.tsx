// Admin-only (plan amendments D3): ci_stats() computes this card's share-link
// figures from ci_share_tokens, which has an admin-only RLS policy, so an SA
// session would read 0 rather than the truth. The card self-gates rather than
// trusting the caller to remember — do not render it for a non-admin.
//
// 🚨 The self-gate is the SECOND line of defence, not the first. Hiding a
// component does not remove its data from the RSC payload, and for eleven days
// that is exactly what happened: every viewer's browser received the delivery
// object this card refuses to draw (design review 2026-09-14, P1). The server now
// projects it away — lib/ci-stats/viewer-projection.ts — which is why every field
// below is optional on the prop type.
import Link from 'next/link'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { dataCompletenessHref } from '@/lib/detachments/data-completeness-href'
import type { CiViewerDelivery } from '@/lib/ci-stats/viewer-projection'
// ci_stats() counts a 'complained' bucket and ranks it in its precedence order
// (failed > bounced > complained > delayed > delivered > sent), so a recipient
// marking a client report as spam MUST appear here — omitting the key drops it
// from the bar, the legend, the table twin, the aria-label and the summary at
// once. Distinct hue, not a third red: it is a different failure from a bounce.
const KEYS = [['delivered', 'Delivered', 'bg-emerald-600'], ['sent', 'Sent', 'bg-blue-500'], ['delivery_delayed', 'Delayed', 'bg-amber-500'], ['bounced', 'Bounced', 'bg-rose-600'], ['failed', 'Failed', 'bg-rose-800'], ['complained', 'Marked spam', 'bg-fuchsia-700'], ['no_record', 'No record', 'bg-gray-400']] as const
// The prop is the PROJECTED delivery object: every field this card reads is
// absent for a non-admin, because the server strips it rather than trusting this
// self-gate to be the only thing between the data and the browser
// (lib/ci-stats/viewer-projection.ts). The `status` check below is therefore both
// the type narrowing and a second, independent reading of the same rule — if the
// projection ever reaches here with the fields gone but `isAdmin` true, the card
// renders nothing instead of "undefined delivered".
export function DeliveryStatus({ delivery, emailed, isAdmin, onViewAll, showTable, onToggleTable }: { delivery: CiViewerDelivery; emailed: number; isAdmin: boolean; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  if (!isAdmin || !delivery.status) return null
  const s = delivery.status
  const resends = delivery.resends ?? 0
  const shareIssued = delivery.share_issued ?? 0
  const shareOpened = delivery.share_opened ?? 0
  const noRecipient = delivery.sites_without_recipient ?? 0
  const table = { columns: ['Status', 'Reports'], rows: [...KEYS.map(([k, l]) => [l, s[k]] as [string, number]), ['Re-sent', resends], ['Share links issued', shareIssued], ['Share links opened', shareOpened], ['Sites with no client recipient', noRecipient]] }
  return (
    <ChartCard id="delivery" title="Report delivery" tag="internal" hint={<span>{emailed.toLocaleString('en-PH')} emailed · {resends} re-sent</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={emailed ? 'ready' : 'empty'} emptyText="No reports emailed in this view."
      summary={`${s.delivered} delivered, ${s.bounced + s.failed + s.complained} bounced, failed or marked spam, ${s.no_record} with no delivery record.`}>
      <div className="grid gap-2">
        <div className="flex h-11 overflow-hidden rounded-md border border-gray-200 md:h-[22px]" role="img" aria-label={KEYS.map(([k, l]) => `${l} ${s[k]}`).join(', ')}>
          {KEYS.map(([k, , bg]) => s[k] ? <span key={k} style={{ flex: s[k] }} className={cn('block', bg)} /> : null)}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-700">{KEYS.map(([k, l, bg]) => <span key={k} className="inline-flex items-center gap-1.5"><i className={cn('inline-block h-2.5 w-2.5 rounded-full', bg)} />{l} <b>{s[k]}</b></span>)}</div>
        <p className="text-xs text-gray-600">Share links: {shareIssued} issued · {shareOpened} opened · {noRecipient ? <Link href={dataCompletenessHref('client_email_recipients')} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>{noRecipient} sites have no client recipient on file</Link> : 'every site has a client recipient'}</p>
      </div>
    </ChartCard>
  )
}
