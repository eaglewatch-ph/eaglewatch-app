'use client'

// components/reports/sa-payroll/CorrectionHistory.tsx
//
// The list of applied / reverted / declined / withdrawn sound-off corrections, shared by the Corrections page and the sound-off detail page.
//
// Rules this file keeps:
//  - PLAIN DATA in: `items` and `controls` (a record of correctionId -> may this viewer act?) are computed on the server with
//    correctionControlsVisible; functions cannot cross the RSC boundary. Revert renders only when
//    controls[id] && status === 'applied' && isLatestForRows. The server action re-checks everything (requireCorrector).
//  - A Revert that could only fail (a later applied correction shares its rows) is replaced, for a viewer who may revert, by a link
//    "Revert the later <kind> first" to the blocking correction (blockedByCorrectionId, ?correction=<id>). The server still answers
//    later_correction if two tabs race; once the blocker is reverted the next render has no blocker and the button is back.
//  - CLIENT-SAFE imports only (types, rules.ts REASON_MAX, links.ts). Never history.ts / gate.ts (server-only).
//  - Every time is PHT through <PhtDateTime>. No clock reads.
//  - Reverting an ADDED row's correction from that added row's own page (`currentSoundoffId` is not the correction's target) soft-deletes
//    the page being viewed (it would 404), so a successful revert router.push()es to the TARGET's page - or, when the target is in
//    Trash, to the Corrections page - and does not refresh. From the target's own page there is no navigation: the action's response
//    carries the fresh render.
//  - Revert asks for a reason, shows the server's non-blocking warnings (previewRevertCorrection), puts the server's error copy
//    in role="alert", and busy state is per row. A REJECTED action promise never shows exception text: fixed words + a breadcrumb
//    + one router.refresh() (Rule S).
import { useEffect, useId, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import CorrectionStatusBadge from './CorrectionStatusBadge'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import { REASON_MAX } from '@/lib/sa-payroll/corrections/rules'
import { formatReviewerChange } from '@/lib/sa-payroll/corrections/reviewer-change'
import type { CorrectionListItem } from '@/lib/sa-payroll/corrections/history'
import { previewRevertCorrection, revertSoundoffCorrection } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'

const SOUNDOFF_PAGE = '/dashboard/reports/securityassistant/soundoff'
export const REVERT_REJECTED = 'Revert failed — check your connection and try again.'

export function correctionRowId(id: string) {
  return `correction-${id}`
}
export const HIGHLIGHT_RING = 'ring-2 ring-blue-500 ring-offset-1'

function Summary({ item }: { item: CorrectionListItem }) {
  switch (item.kind) {
    case 'correct_time':
      return (
        <>Time corrected from <PhtDateTime value={item.fromAt} preset="medium" /> → <PhtDateTime value={item.toAt} preset="medium" /></>
      )
    case 'add_end':
      return <>End added at <PhtDateTime value={item.toAt} preset="medium" /></>
    case 'add_start':
      return <>Start added at <PhtDateTime value={item.toAt} preset="medium" /></>
    case 'mark_day_off':
      return <>Marked as a day off</>
    case 'trash':
      return <>Moved to Trash</>
  }
}

const BLOCKER_NOUN: Record<CorrectionListItem['kind'], string> = {
  correct_time: 'time correction', add_end: 'added End', add_start: 'added Start', mark_day_off: 'day-off correction', trash: 'Trash correction',
}

function HistoryRow({
  item, canRevert, blocker, highlighted, showSa, soundoffLinks, currentSoundoffId,
}: {
  item: CorrectionListItem; canRevert: boolean
  /** Set when this viewer may revert the row but a later applied correction blocks it: that correction's id and, when it is on this page, its kind. */
  blocker: { id: string; kind: CorrectionListItem['kind'] | null } | null
  highlighted: boolean; showSa: boolean; soundoffLinks: boolean; currentSoundoffId: string | null
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const uid = useId()
  const rowRef = useRef<HTMLLIElement>(null)
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [warningsUnknown, setWarningsUnknown] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (highlighted) rowRef.current?.scrollIntoView?.({ block: 'center' })
  }, [highlighted])

  const reverted = item.status === 'reverted'
  // a request that was never applied: only a line saying so (and the note) - no Revert, no other control, whatever `controls` says
  const undecided = item.status === 'rejected' || item.status === 'cancelled'
  const reasonOk = reason.trim().length > 0

  async function openPrompt() {
    setOpen(true); setError(null); setWarnings([]); setWarningsUnknown(false)
    try {
      const r = await previewRevertCorrection({ correctionId: item.id })
      if ('error' in r) setError(r.error)
      else setWarnings(r.warnings)
    } catch {
      // the warnings are advice, not a gate: the revert itself re-checks everything on the server
      addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-revert')
      setWarningsUnknown(true)
    }
  }

  async function confirmRevert() {
    if (busy || !reasonOk) return
    setBusy(true); setError(null)
    try {
      const r = await revertSoundoffCorrection({ correctionId: item.id, reason })
      // The action returned (ok or a returned error): the server answered, so a stale connection-lost toast goes (h34).
      const owed = noteServerReached()
      if ('error' in r) {
        setError(r.error)
        if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
        return
      }
      setOpen(false); setReason('')
      if (currentSoundoffId && item.soundoffId !== currentSoundoffId) {
        // we are standing on the row this correction ADDED, and the revert just moved it to Trash: leave before it 404s
        router.push(item.targetInTrash ? correctionsHref({ correction: item.id }) : `${SOUNDOFF_PAGE}/${item.soundoffId}`)
        return
      }
      // the action revalidated this page: its own response carries the fresh list (no router.refresh here)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-revert')
      setError(actionFailureText(e, REVERT_REJECTED))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setBusy(false)
    }
  }

  const when = item.decidedAt ?? item.requestedAt
  // "approve with a different time": only a request that was applied (still applied, or since reverted) can carry one
  const change = (item.status === 'applied' || item.status === 'reverted')
    ? formatReviewerChange({ proposedAt: item.proposedAt, reviewerProposedAt: item.reviewerProposedAt })
    : null
  return (
    <li
      id={correctionRowId(item.id)}
      ref={rowRef}
      className={cn('rounded-lg border border-gray-200 bg-white p-3 text-sm', highlighted && HIGHLIGHT_RING)}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
        {showSa && (
          item.saName ? (
            <Link href={correctionsHref({ sa: item.saId })} className={cn('font-medium text-blue-700 hover:underline inline-flex items-center', TAP_MD)}>{item.saName}</Link>
          ) : (
            <span className="font-medium text-gray-700">Security Assistant</span>
          )
        )}
        <PhtDateTime value={when} preset="medium" />
        {(item.kind === 'add_end' || item.kind === 'add_start') && (
          <span className="rounded-full bg-blue-50 px-2 py-0.5 text-blue-800">Added by correction</span>
        )}
        {item.targetInTrash && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-amber-900">In Trash</span>}
        {item.createdInTrash && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-amber-900">Added row in Trash</span>}
        {(reverted || item.status === 'rejected' || item.status === 'cancelled') && <CorrectionStatusBadge status={item.status} />}
      </div>

      <p className={cn('mt-1 text-gray-900', reverted && 'line-through text-gray-500')} data-testid="correction-line">
        {undecided && 'Asked: '}<Summary item={item} />
        {!undecided && item.decidedByName ? ` by ${item.decidedByName}` : ''} — {item.reason}
      </p>

      {change && (
        <p className="mt-1 text-gray-800" data-testid="reviewer-change-line">
          {change}{item.decisionNote ? ` — ${item.decisionNote}` : ''}
        </p>
      )}

      {item.status === 'rejected' && (
        <p className="mt-1 text-gray-700" data-testid="decline-line">
          Declined{item.decidedByName ? ` by ${item.decidedByName}` : ''}{item.decisionNote ? ` — ${item.decisionNote}` : ''}
        </p>
      )}
      {item.status === 'cancelled' && (
        <p className="mt-1 text-gray-700" data-testid="withdrawn-line">
          Withdrawn or cancelled{item.decisionNote ? ` — ${item.decisionNote}` : ''}
        </p>
      )}

      {reverted && (
        <p className="mt-1 text-gray-700" data-testid="revert-line">
          Reverted{item.revertedByName ? ` by ${item.revertedByName}` : ''} — {item.revertReason}
          {item.revertedAt && <> (<PhtDateTime value={item.revertedAt} preset="medium" />)</>}
        </p>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-3">
        {soundoffLinks && !item.targetInTrash && (
          // tap-ok: inline data link in a history row, not an action control
          <Link href={`${SOUNDOFF_PAGE}/${item.soundoffId}`} className="text-xs text-blue-700 hover:underline">Open sound-off</Link>
        )}
        {canRevert && !open && (
          <button
            type="button"
            onClick={() => { void openPrompt() }}
            className={cn('inline-flex items-center rounded border border-gray-300 bg-white px-3 py-1 text-sm text-gray-800 hover:bg-gray-50', TAP_ALWAYS)}
          >
            Revert
          </button>
        )}
        {blocker && (
          <Link
            href={correctionsHref({ correction: blocker.id })}
            data-testid="revert-blocker"
            className={cn('inline-flex items-center text-sm text-blue-700 hover:underline', TAP_MD)}
          >
            Revert the later {blocker.kind ? BLOCKER_NOUN[blocker.kind] : 'correction'} first
          </Link>
        )}
      </div>

      {canRevert && open && (
        <form
          className="mt-2 space-y-2 rounded border border-gray-200 bg-gray-50 p-3"
          onSubmit={(e) => { e.preventDefault(); void confirmRevert() }}
        >
          <p className="text-xs text-gray-700">
            {item.kind === 'trash' ? 'This puts the sound-off back from Trash.' : 'This restores the sound-offs to how they were before the correction.'}
          </p>
          {warnings.length > 0 && (
            <ul role="status" className="list-disc space-y-0.5 rounded border border-amber-200 bg-amber-50 py-2 pl-6 pr-2 text-xs text-amber-900">
              {warnings.map((w) => <li key={w}>{w}</li>)}
            </ul>
          )}
          {warningsUnknown && (
            <p role="status" className="text-xs text-gray-500">Couldn&apos;t check for warnings — you can still revert; the server checks again.</p>
          )}
          <label htmlFor={`${uid}-reason`} className="block text-xs font-medium text-gray-700">Reason for reverting</label>
          <textarea
            id={`${uid}-reason`}
            value={reason}
            maxLength={REASON_MAX}
            rows={2}
            onChange={(e) => { setReason(e.target.value); setError(null) }}
            className={cn('block w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm', TAP_ALWAYS)}
          />
          {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={busy || !reasonOk}
              aria-busy={busy}
              className={cn('inline-flex items-center rounded bg-red-600 px-3 py-1 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50', TAP_ALWAYS)}
            >
              {busy ? 'Reverting…' : 'Confirm revert'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => { setOpen(false); setError(null) }}
              className={cn('inline-flex items-center rounded border border-gray-300 bg-white px-3 py-1 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-50', TAP_ALWAYS)}
            >
              Keep it
            </button>
          </div>
        </form>
      )}
    </li>
  )
}

export default function CorrectionHistory({
  items, controls, highlightId = null, showSa = false, soundoffLinks = false, currentSoundoffId = null, emptyText = 'No corrections yet.',
}: {
  items: CorrectionListItem[]
  /** correctionId -> may this viewer Revert it? Computed on the server with correctionControlsVisible. */
  controls: Record<string, boolean>
  highlightId?: string | null
  showSa?: boolean
  /** Show an "Open sound-off" link (the viewer can open the sound-off page). */
  soundoffLinks?: boolean
  /** The sound-off whose page this list is drawn on (the detail page); null on the Corrections page. */
  currentSoundoffId?: string | null
  emptyText?: string
}) {
  const kindById = new Map(items.map((i) => [i.id, i.kind]))
  if (items.length === 0) return <p className="rounded-lg border border-gray-200 bg-white px-4 py-6 text-center text-sm text-gray-500">{emptyText}</p>
  return (
    <ul className="space-y-2">
      {items.map((item) => (
        <HistoryRow
          key={item.id}
          item={item}
          canRevert={controls[item.id] === true && item.status === 'applied' && item.isLatestForRows}
          blocker={
            controls[item.id] === true && item.status === 'applied' && !item.isLatestForRows && item.blockedByCorrectionId
              ? { id: item.blockedByCorrectionId, kind: kindById.get(item.blockedByCorrectionId) ?? null }
              : null
          }
          highlighted={highlightId === item.id}
          showSa={showSa}
          soundoffLinks={soundoffLinks}
          currentSoundoffId={currentSoundoffId}
        />
      ))}
    </ul>
  )
}
