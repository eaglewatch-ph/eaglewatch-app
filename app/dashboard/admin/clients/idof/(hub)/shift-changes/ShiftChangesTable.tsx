'use client'

// The shift-time changes table with its review controls. Writes: markShiftChangesReviewed / undoShiftChangeReview
// (review-actions.ts), neither revalidates, so a success is ONE safe refresh here and a rejection (deploy invalidated the
// action, network drop) also refreshes once because the write may have landed (through useSafeRefresh: a bare refresh that fails
// hard-reloads the page). Busy state is plain state (one write at a time).
import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { StatusChip } from '@/components/ui/status-chip'
import { fmtHrs } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { fmtOrderRates, type ShiftHours } from '@/lib/shift-audit/order-hours'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import { CHANGER_KIND_LABELS, rowNeedsReview, type ChangerKind, type ShiftChangeRow } from '@/lib/shift-audit/shift-change-feed'
import { markShiftChangesReviewed, undoShiftChangeReview } from './review-actions'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const KIND_CHIP: Record<ChangerKind, string> = {
  admin: 'bg-purple-100 text-purple-800',
  sa: 'bg-blue-100 text-blue-800',
  system: 'bg-gray-100 text-gray-700',
  unknown: 'bg-amber-100 text-amber-800',
}

type Outcome =
  | { ok: true; message: string; quiet?: boolean }
  | { ok: false; error: string }

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-PH')} ${n === 1 ? one : many}`

/** Success copy built ONLY from the counts the server returned. Mark drops ids that no longer exist and skips ones another
 *  admin reviewed first, so the number sent is never claimed as done. */
function markMessage(sent: number, reviewed: number, alreadyReviewed: number): { message: string; quiet: boolean } {
  const gone = Math.max(0, sent - reviewed - alreadyReviewed)
  const parts: string[] = []
  if (reviewed > 0) parts.push(`Marked ${plural(reviewed, 'change', 'changes')} reviewed.`)
  if (alreadyReviewed > 0) parts.push(`${plural(alreadyReviewed, 'was', 'were')} already reviewed by another admin.`)
  if (gone > 0) parts.push(`${plural(gone, 'change no longer exists', 'changes no longer exist')}.`)
  if (parts.length === 0) parts.push('Nothing to mark.')
  return { message: parts.join(' '), quiet: reviewed === 0 }
}

const orderText = (rates: number[] | null) =>
  rates === null ? 'could not check' : rates.length ? `order ${fmtOrderRates(rates)}` : 'no order'

export default function ShiftChangesTable({ rows, canReview, hourChecks }: {
  rows: ShiftChangeRow[]
  canReview: boolean
  /** By row id: each changed shift's new hours against today's guard order. */
  hourChecks?: Record<string, ShiftHours[]>
}) {
  const safeRefresh = useSafeRefresh()
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const open = rows.filter(rowNeedsReview)

  async function run(key: string, call: () => Promise<Outcome>, rejected: { verb: string; done: string; area: string }) {
    if (busyKey) return
    setBusyKey(key)
    setStatus('')
    try {
      const r = await call()
      // The server answered (neither action revalidates): the ok path refreshes below, a returned error only when an earlier
      // rejected call owes one (it may have landed).
      const refreshOwed = noteServerReached()
      if (r.ok) {
        setStatus(r.message)
        if (r.quiet) toast.info(r.message)
        else toast.success(r.message)
        setConfirmOpen(false)
        await safeRefresh() // awaited so the busy lock holds until the refresh is decided
      } else {
        setStatus(r.error)
        setConfirmOpen(false)
        if (refreshOwed) await safeRefresh()
      }
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress
      // Rule S: a fixed sentence, never the caught text; the write may have landed, so refresh once.
      addBreadcrumbLazy('action.rejected', rejected.area)
      const message = actionFailureText(e, maybeDoneText(rejected.verb, rejected.done))
      setStatus(message)
      toast.error(message)
      setConfirmOpen(false)
      if (!isSignedOutRejection(e)) await safeRefresh() // awaited so the busy lock holds until the refresh is decided
    } finally {
      setBusyKey(null)
    }
  }

  async function sendMark(ids: string[]): Promise<Outcome> {
    const r = await markShiftChangesReviewed(ids)
    if (!r.ok) return r
    return { ok: true, ...markMessage(ids.length, r.reviewed, r.alreadyReviewed) }
  }

  const markOne = (r: ShiftChangeRow) =>
    run(r.id, () => sendMark([r.id]), { verb: 'Mark reviewed', done: 'marked', area: 'shift-review:mark' })
  const undoOne = (r: ShiftChangeRow) =>
    run(
      r.id,
      async () => {
        // The loader's reviewed_at, RAW: Date/toISOString would drop the microseconds and the delete would match nothing.
        const res = await undoShiftChangeReview(r.id, r.review!.reviewedAt)
        if (!res.ok) return res
        return { ok: true, message: res.alreadyUndone ? 'Already undone by another admin.' : 'Review undone.' }
      },
      { verb: 'Undo', done: 'undone', area: 'shift-review:undo' },
    )
  const markAll = () =>
    run('all', () => sendMark(open.map((r) => r.id)), { verb: 'Mark reviewed', done: 'marked', area: 'shift-review:mark-all' })

  return (
    <div className="space-y-2">
      <p role="status" aria-live="polite" className={cn('text-sm text-gray-700', !status && 'sr-only')}>{status}</p>
      {canReview && open.length > 0 && (
        <div className="flex justify-end">
          <Button type="button" size="sm" variant="outline" className={TAP_MD} disabled={busyKey !== null} onClick={() => setConfirmOpen(true)}>
            {`Mark all shown reviewed (${open.length})`}
          </Button>
        </div>
      )}
      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs font-semibold text-gray-600">
            <tr>
              <th className="px-4 py-2.5 whitespace-nowrap">When</th>
              <th className="px-4 py-2.5">Detachment</th>
              <th className="px-4 py-2.5">Changed by</th>
              <th className="px-4 py-2.5">Change</th>
              <th className="px-4 py-2.5">New hours / order today</th>
              <th className="px-4 py-2.5">Review</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((r) => (
              <tr key={r.id} className="align-top">
                <td className="px-4 py-3 whitespace-nowrap text-xs text-gray-600">
                  <PhtDateTime value={r.changedAt} preset="medium" />
                </td>
                <td className="px-4 py-3">
                  {r.detachmentFound ? (
                    <Link href={`/dashboard/admin/clients/detachments/${r.detachmentId}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700 hover:underline')}>
                      {r.detachmentName}
                    </Link>
                  ) : (
                    <span className="font-medium text-gray-500">{r.detachmentName}</span>
                  )}
                  {r.clientName && <div className="text-xs text-gray-500">{r.clientName}</div>}
                </td>
                <td className="px-4 py-3">
                  <span className="text-gray-800">{r.changer.name}</span>{' '}
                  <span className={cn('ml-1 rounded-full px-2 py-0.5 text-[11px] font-medium', KIND_CHIP[r.changer.kind])}>
                    {CHANGER_KIND_LABELS[r.changer.kind]}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <ul className="space-y-0.5">
                    {r.changes.map((c) => (
                      <li key={c.field} className="text-xs text-gray-700">
                        <span className="text-gray-500">{c.label}:</span>{' '}
                        <span className="font-mono">{c.from}</span>
                        <span className="mx-1 text-gray-400">→</span>
                        <span className="font-mono text-gray-900">{c.to}</span>
                      </li>
                    ))}
                  </ul>
                </td>
                <td className="px-4 py-3">
                  <ul className="space-y-0.5">
                    {(hourChecks?.[r.id] ?? []).map((h) => (
                      <li key={h.shift} className="whitespace-nowrap text-xs text-foreground">
                        <span className="text-muted-foreground">{h.shift === 'ds' ? 'Day' : 'Night'}:</span>{' '}
                        {h.hours === null ? 'hours not set' : `${fmtHrs(h.hours)} h`} · {orderText(h.rates)}
                        {h.differs && <StatusChip tone="warning" icon="attention" className="ml-1">Differs</StatusChip>}
                      </li>
                    ))}
                  </ul>
                </td>
                <td className="px-4 py-3">
                  {r.review ? (
                    <div className="space-y-1">
                      {/* reviewerName is already a sentence-ready name ("a former user" when the account is gone). */}
                      <p className="text-xs text-gray-600">
                        Reviewed by {r.review.reviewerName} · <PhtDateTime value={r.review.reviewedAt} preset="medium" />
                      </p>
                      {canReview && (
                        <Button type="button" size="sm" variant="outline" className={TAP_MD} disabled={busyKey !== null}
                          aria-label={`Undo review: ${r.detachmentName}`} onClick={() => undoOne(r)}>
                          {busyKey === r.id ? 'Undoing…' : 'Undo'}
                        </Button>
                      )}
                    </div>
                  ) : r.reviewable && canReview ? (
                    <Button type="button" size="sm" className={TAP_MD} disabled={busyKey !== null}
                      aria-label={`Mark reviewed: ${r.detachmentName}`} onClick={() => markOne(r)}>
                      {busyKey === r.id ? 'Saving…' : 'Mark reviewed'}
                    </Button>
                  ) : (
                    <span className="text-xs text-gray-400">{r.reviewable ? 'Needs review' : '—'}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Mark all shown reviewed?"
        description={`This marks the ${open.length} shift-time change${open.length === 1 ? '' : 's'} on this page as reviewed by you. You can undo each one afterwards.`}
        confirmLabel="Mark reviewed"
        pendingLabel="Saving…"
        pending={busyKey === 'all'}
        onConfirm={markAll}
      />
    </div>
  )
}
