'use client'

// app/dashboard/reports/admin/sa-payroll/corrections/CorrectionsWaiting.tsx
//
// The WAITING requests on the Corrections page (status `requested`): a request stranded between a direct fix's insert and its
// apply, or (4b) one an SA filed. Each can be retried (the Fix dialog in resume mode: it PREVIEWS the stored proposal and nothing
// commits until the admin presses Apply on that preview) or cancelled.
//
// PLAIN DATA in (functions cannot cross the RSC boundary): `controls` is computed on the server with correctionControlsVisible.
// A request the SA filed themself (requestedByOwnLogin) is theirs to withdraw, so neither button shows for it.
// Cancel asks first (ConfirmActionDialog); the server error copy is shown in role="alert"; a REJECTED action promise shows fixed
// words + a breadcrumb + one safe refresh (Rule S, h34). The action revalidates this page, so a success needs no refresh.
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import SoundoffFixDialog, { type FixTarget } from '@/components/reports/sa-payroll/SoundoffFixDialog'
import { correctionRowId, HIGHLIGHT_RING } from '@/components/reports/sa-payroll/CorrectionHistory'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import type { CorrectionListItem } from '@/lib/sa-payroll/corrections/history'
import { cancelWaitingCorrection } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'
import { useHoldAutoRefresh } from './CorrectionsLive'

export const OWN_LOGIN_UNKNOWN_NOTE = "Couldn't check who filed this — reload to retry."
export const CANCEL_REJECTED = 'Cancel failed — check your connection and try again.'

const KIND_WORD: Record<CorrectionListItem['kind'], string> = {
  correct_time: 'Correct the time', add_end: 'Add an End', add_start: 'Add a Start', mark_day_off: 'Mark as a day off', trash: 'Move to Trash',
}

/** The Fix dialog's target for a waiting request, or null when the sound-off is not (or no longer) a Start / End that can be resumed. */
function resumeTarget(item: CorrectionListItem): FixTarget | null {
  if (!item.targetAt || (item.targetType !== 'start' && item.targetType !== 'end')) return null
  return {
    soundoffId: item.soundoffId,
    saName: item.saName ?? 'Security Assistant',
    kind: item.targetType === 'start' ? 'unpaired_start' : 'orphan_end',
    at: item.targetAt,
    onDutyNow: false,
  }
}

function WaitingRow({ item, canAct, nowMs, highlighted, soundoffLinks }: {
  item: CorrectionListItem; canAct: boolean; nowMs: number; highlighted: boolean; soundoffLinks: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const rowRef = useRef<HTMLLIElement>(null)
  const [resuming, setResuming] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useHoldAutoRefresh(resuming || confirming || busy)   // never re-render the page under an open dialog or a running action

  useEffect(() => {
    if (highlighted) rowRef.current?.scrollIntoView?.({ block: 'center' })
  }, [highlighted])

  const target = resumeTarget(item)
  // an SA-filed request is theirs to withdraw; when who filed it is unknown (employee row unreadable) the buttons stay hidden too
  const showButtons = canAct && !item.requestedByOwnLogin && !item.ownLoginUnknown

  async function cancel() {
    if (busy) return
    setBusy(true); setError(null)
    try {
      const r = await cancelWaitingCorrection({ correctionId: item.id })
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
      const owed = noteServerReached()
      if ('error' in r) {
        setError(r.error)
        if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      }
      // success: the action revalidated this page, so its own response carries the list without this row
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-cancel')
      setError(actionFailureText(e, CANCEL_REJECTED))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  return (
    <li
      id={correctionRowId(item.id)}
      ref={rowRef}
      className={cn('rounded-lg border border-amber-200 bg-amber-50/50 p-3 text-sm', highlighted && HIGHLIGHT_RING)}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-600">
        {item.saName ? (
          <Link href={correctionsHref({ sa: item.saId })} className={cn('font-medium text-blue-700 hover:underline inline-flex items-center', TAP_MD)}>{item.saName}</Link>
        ) : (
          <span className="font-medium text-gray-700">Security Assistant</span>
        )}
        <span>filed <PhtDateTime value={item.requestedAt} preset="medium" /></span>
        {item.requestedByOwnLogin && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-gray-700">Filed by the SA</span>}
        {item.ownLoginUnknown && <span role="status" className="text-gray-500">{OWN_LOGIN_UNKNOWN_NOTE}</span>}
      </div>
      <p className="mt-1 text-gray-900" data-testid="waiting-line">
        {KIND_WORD[item.kind]}
        {item.toAt ? <> at <PhtDateTime value={item.toAt} preset="medium" /></> : null} — {item.reason}
      </p>
      {item.targetAt && (
        <p className="mt-0.5 text-xs text-gray-500">
          Sound-off filed <PhtDateTime value={item.targetAt} preset="medium" />
        </p>
      )}

      {showButtons && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {target ? (
            <button
              type="button"
              onClick={() => setResuming(true)}
              disabled={busy}
              className={cn('inline-flex items-center rounded border border-gray-300 bg-white px-3 py-1 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-50', TAP_ALWAYS)}
            >
              Retry
            </button>
          ) : (
            <span className="text-xs text-gray-500">This sound-off can&apos;t be retried from here — cancel the request.</span>
          )}
          <button
            type="button"
            onClick={() => setConfirming(true)}
            disabled={busy}
            aria-busy={busy}
            className={cn('inline-flex items-center rounded border border-red-300 bg-white px-3 py-1 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50', TAP_ALWAYS)}
          >
            Cancel request
          </button>
          {soundoffLinks && (
            // tap-ok: inline data link, not an action control
            <Link href={`/dashboard/reports/securityassistant/soundoff/${item.soundoffId}`} className="text-xs text-blue-700 hover:underline">Open sound-off</Link>
          )}
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}

      <ConfirmActionDialog
        open={confirming}
        onOpenChange={(o) => { if (!busy) setConfirming(o) }}
        title="Cancel this waiting request?"
        description="The request is dropped and the sound-off stays as it is. You can fix it again afterwards."
        confirmLabel="Cancel request"
        pendingLabel="Cancelling…"
        pending={busy}
        onConfirm={() => { void cancel() }}
      />

      {resuming && target && (
        <SoundoffFixDialog
          target={target}
          nowMs={nowMs}
          resume={{ correctionId: item.id }}
          onClose={() => setResuming(false)}
        />
      )}
    </li>
  )
}

export default function CorrectionsWaiting({ items, controls, nowMs, highlightId = null, soundoffLinks = false }: {
  items: CorrectionListItem[]
  /** correctionId -> may this viewer Retry / Cancel it? Computed on the server with correctionControlsVisible. */
  controls: Record<string, boolean>
  /** Server-provided now (epoch ms) for the Fix dialog; this file reads no clock. */
  nowMs: number
  highlightId?: string | null
  soundoffLinks?: boolean
}) {
  if (items.length === 0) return <p className="rounded-lg border border-gray-200 bg-white px-4 py-4 text-center text-sm text-gray-500">No waiting requests.</p>
  return (
    <ul className="space-y-2">
      {items.map((item) => (
        <WaitingRow key={item.id} item={item} canAct={controls[item.id] === true} nowMs={nowMs} highlighted={highlightId === item.id} soundoffLinks={soundoffLinks} />
      ))}
    </ul>
  )
}
