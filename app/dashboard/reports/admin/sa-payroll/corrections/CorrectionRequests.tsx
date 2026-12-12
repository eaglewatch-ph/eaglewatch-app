'use client'

// app/dashboard/reports/admin/sa-payroll/corrections/CorrectionRequests.tsx
//
// The REQUESTED cards on the Corrections page: corrections an SA asked for (status `requested`, filed by the SA's own login). Each card
// shows who asked, what they want in words, why, and - from a strict server-side preview - what it would do to every payroll period
// it touches. The reviewer then Approves (applies it, with an optional note) or Rejects (a note is required). Rows an admin started
// and left stranded are NOT here: they keep Retry / Cancel in CorrectionsWaiting.
//
// Rules this file keeps:
//  - PLAIN DATA in (`cards`, `highlightId`, `soundoffLinks`): `controls` per card is computed on the server with correctionControlsVisible.
//    A view-only admin, or an admin on their own SA record, sees every card and preview but no Approve / Reject. The actions re-check.
//  - Approve sends the fingerprint of the preview THIS card displayed (a lazily loaded preview replaces it); the server refuses if the
//    fresh preview differs ('stale': the card re-runs its preview), or if the sound-offs changed since the SA asked ('stale_snapshot':
//    the card flips to "out of date" and only Reject stays), or the duty is no longer open ('not_open').
//  - The page is NOT re-rendered by Approve / Reject (it runs up to 20 strict previews per render): a decided card is removed LOCALLY
//    and ONE tiny action (refreshCorrectionsLists) refreshes the Applied / Rejected lists, once when the last card is decided or when
//    the reviewer clicks "Refresh lists". Never a refresh on success.
//  - Approve can apply a DIFFERENT time (timed kinds): the form has a Manila-time field prefilled with the SA's ask. Any change disables
//    Approve at once, re-runs the strict preview for the new time 700 ms after the last keystroke (a sequence counter drops superseded
//    answers) and makes the note required; typing the SA's time back re-previews without it. The time is sent only when it differs.
//  - Approve and Reject are inline forms (a textarea cannot live in ConfirmActionDialog, whose description renders inside a Radix <p>).
//  - Rule S: a REJECTED action promise (a lost response: the decision may or may not have landed) shows REQUEST_ERRORS.network, never the
//    exception text, leaves a breadcrumb and refreshes the page ONCE so the card shows what the server actually has. Busy state is per card.
import { useEffect, useId, useRef, useState } from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { isoToPhtLocal, phtLocalToIso } from '@/lib/datetime/pht'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { correctionRowId, HIGHLIGHT_RING } from '@/components/reports/sa-payroll/CorrectionHistory'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import type { RequestCard, RequestPreview } from '@/lib/sa-payroll/corrections/history'
import type { CellEffect } from '@/lib/sa-payroll/corrections/preview'
import { REQUEST_ERRORS, REQUEST_INPUT_ERRORS, REVIEW_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'
import { previewWaitingCorrection, refreshCorrectionsLists } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'
import { approveCorrectionRequest, rejectCorrectionRequest } from '@/app/dashboard/reports/admin/sa-payroll/correction-review-actions'
import { useHoldAutoRefresh, useNoteDecided } from './CorrectionsLive'

export const NOTE_MAX = 500
export const DECISION_SAVED = 'Decision saved'
export const DECISION_SAVED_NOT_SENT = 'Decision saved. The SA has switched this notice off, so none was sent.'
export const REFRESH_HINT = 'Applied / Rejected lists update when you refresh'
/** The preview for an edited time runs this long after the LAST change: a datetime-local fires onChange per segment and mobile pickers rarely blur. */
export const PREVIEW_DEBOUNCE_MS = 700
export const CHECKING_TIME = 'Checking the effect of the new time…'

const FIX_WORD: Record<RequestCard['item']['kind'], string> = {
  correct_time: 'Correct the time', add_end: 'Add an End', add_start: 'Add a Start', mark_day_off: 'Mark as a day off', trash: 'Move to Trash',
}
const TIMED = new Set<RequestCard['item']['kind']>(['correct_time', 'add_end', 'add_start'])

/** "Add an End at <time>" as plain text (for accessible names). */
function fixText(item: RequestCard['item']): string {
  return TIMED.has(item.kind) && item.proposedAt ? `${FIX_WORD[item.kind]} at ${formatPhtDateTime(item.proposedAt, 'medium')}` : FIX_WORD[item.kind]
}

/** "0926: 2 → 0 open duties, worked +11.5 h" */
function effectLine(c: CellEffect): string {
  const label = c.periodCode ?? `${c.periodStart} to ${c.periodEnd}`
  const hours = (c.workedMinsAfter - c.workedMinsBefore) / 60
  const worked = hours === 0 ? 'worked no change' : `worked ${hours > 0 ? '+' : '-'}${Math.abs(hours).toFixed(1)} h`
  return `${label}: ${c.openBefore} → ${c.openAfter} open duties, ${worked}`
}

const btn = 'inline-flex items-center rounded border px-3 py-1 text-sm disabled:opacity-50'

/** The notice under a decided card. `skipped` = the SA (or the kind) is switched off: nothing failed, so no "could not be notified". */
function decidedNotice(r: { notified: boolean; skipped?: string }): string {
  if (r.notified) return DECISION_SAVED
  return r.skipped === 'opted_out' || r.skipped === 'registry_disabled' ? DECISION_SAVED_NOT_SENT : REVIEW_ERRORS.decidedButNotNotified
}

function RequestCardView({ card, highlighted, soundoffLinks, onDecided }: {
  card: RequestCard; highlighted: boolean; soundoffLinks: boolean; onDecided: (id: string, notice: string) => void
}) {
  const { item, controls } = card
  const uid = useId()
  const safeRefresh = useSafeRefresh()
  const rowRef = useRef<HTMLLIElement>(null)
  const [preview, setPreview] = useState<RequestPreview>(card.preview)
  const [mode, setMode] = useState<'idle' | 'approve' | 'reject'>('idle')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<null | 'preview' | 'approve' | 'reject'>(null)
  useHoldAutoRefresh(mode !== 'idle' || busy !== null)   // never re-render the page under an open form or a running action
  const [error, setError] = useState<string | null>(null)

  // ---- approve with a DIFFERENT time ----
  const timed = TIMED.has(item.kind) && item.proposedAt !== null
  const initialLocal = isoToPhtLocal(item.proposedAt)            // the SA's ask on the Manila wall clock ('' when none)
  const [timeLocal, setTimeLocal] = useState(initialLocal)
  const [previewTime, setPreviewTime] = useState(initialLocal)   // the time the CURRENT preview was computed for
  const seq = useRef(0)                                          // newest preview request wins; older answers are dropped
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  useEffect(() => {
    if (highlighted) rowRef.current?.scrollIntoView?.({ block: 'center' })
  }, [highlighted])

  const who = item.saName ?? 'Security Assistant'
  const tag = `${who} ${fixText(item)}`
  const fingerprint = preview.ok === true ? preview.preview.fingerprint : null
  const notOpen = preview.ok === false && preview.code === 'not_open'
  const outOfDate = preview.ok === 'out_of_date'
  const showApprove = controls && !notOpen && !outOfDate
  const adjusted = timed && timeLocal !== initialLocal
  const timeValid = !timed || phtLocalToIso(timeLocal) !== null
  const stale = timed && previewTime !== timeLocal                // the shown preview belongs to another time
  const canOpen = fingerprint !== null && busy === null
  const canApprove = canOpen && !stale && timeValid && (!adjusted || note.trim().length > 0)

  function openReject() {
    setMode('reject'); setError(null)
    setNote(outOfDate ? REVIEW_ERRORS.requestOutOfDateRejectNote : notOpen ? REVIEW_ERRORS.rejectPrefillFixedElsewhere : '')
  }

  /** Runs one server action with the card's busy state; a rejected promise is fixed words, never the exception text. */
  async function run(which: 'preview' | 'approve' | 'reject', fn: () => Promise<void>) {
    if (busy) return
    setBusy(which); setError(null)
    try {
      await fn()
    } catch (e) {
      addBreadcrumbLazy('action.rejected', `sa-payroll:correction-request-${which}`)
      setError(actionFailureText(e, REQUEST_ERRORS.network))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setBusy(null)
    }
  }

  /**
   * The server answered (ok or a returned error): a stale connection-lost toast goes (h34). These actions do not revalidate this page (the card is
   * removed client-side), so a refresh owed by an earlier REJECTED action still runs, whatever this result was.
   */
  function reached() { if (noteServerReached()) void safeRefresh() }

  /** The ONE preview call for this card (lazy load, the re-run after a changedSinceLooked, and a time change). `at` = the time field's value. */
  async function loadPreview(at: string = timeLocal) {
    const mine = ++seq.current
    const r = await previewWaitingCorrection({ correctionId: item.id, ...(timed && at !== initialLocal ? { reviewerProposedLocal: at } : {}) })
    reached()
    if (mine !== seq.current) return                             // a newer check superseded this one
    setPreview('preview' in r ? { ok: true, preview: r.preview } : { ok: false, code: r.code ?? 'refused', message: r.error })
    setPreviewTime(at)
  }

  function onTimeChange(v: string) {
    setTimeLocal(v); setError(null)
    seq.current++                                                // drop any answer still in flight
    if (timer.current) clearTimeout(timer.current)
    if (phtLocalToIso(v) === null) return                        // nothing to check until it is a real date and time
    timer.current = setTimeout(() => {
      void (async () => {
        try { await loadPreview(v) } catch (e) {
          addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-request-preview')
          setError(actionFailureText(e, REQUEST_ERRORS.network))
          if (!isSignedOutRejection(e)) void safeRefresh()
        }
      })()
    }, PREVIEW_DEBOUNCE_MS)
  }

  function backToIdle() {
    setMode('idle'); setError(null)
    if (timer.current) clearTimeout(timer.current)
    seq.current++
    if (timeLocal !== initialLocal) {                            // the SA's own time again, with a preview that matches it
      setTimeLocal(initialLocal)
      if (previewTime !== initialLocal) void run('preview', () => loadPreview(initialLocal))
    }
  }

  const approve = () => run('approve', async () => {
    if (fingerprint === null) return
    const r = await approveCorrectionRequest({ correctionId: item.id, expectedFingerprint: fingerprint, note: note.trim() ? note.trim() : null, ...(adjusted ? { reviewerProposedLocal: timeLocal } : {}) })
    reached()
    if (!('error' in r)) { onDecided(item.id, decidedNotice(r)); return }
    if (r.code === 'handled') { onDecided(item.id, r.error); return }
    if (r.code === 'stale_snapshot') { setPreview({ ok: 'out_of_date' }); setMode('idle'); return }
    if (r.code === 'not_open') { setPreview({ ok: false, code: 'not_open', message: r.error }); setMode('idle'); return }
    setError(r.error)
    if (r.code === 'stale') await loadPreview() // the effect changed since the reviewer looked: show the new one, Approve again on that
  })

  const reject = () => run('reject', async () => {
    const r = await rejectCorrectionRequest({ correctionId: item.id, note: note.trim() })
    reached()
    if (!('error' in r)) { onDecided(item.id, decidedNotice(r)); return }
    if (r.code === 'handled') { onDecided(item.id, r.error); return }
    setError(r.error)
  })

  return (
    <li
      id={correctionRowId(item.id)}
      ref={rowRef}
      aria-busy={busy !== null}
      className={cn('rounded-lg border border-amber-200 bg-amber-50/50 p-3 text-sm', highlighted && HIGHLIGHT_RING)}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-600">
        {item.saName ? (
          <Link href={correctionsHref({ sa: item.saId })} className={cn('inline-flex items-center font-medium text-blue-700 hover:underline', TAP_MD)}>{item.saName}</Link>
        ) : (
          <span className="font-medium text-gray-700">Security Assistant</span>
        )}
        <span>asked <PhtDateTime value={item.requestedAt} preset="medium" /></span>
      </div>
      <p className="mt-1 text-gray-900" data-testid="request-line">
        {FIX_WORD[item.kind]}
        {TIMED.has(item.kind) && item.proposedAt ? <> at <PhtDateTime value={item.proposedAt} preset="medium" /></> : null} — {item.reason}
      </p>
      {item.targetAt && (
        <p className="mt-0.5 text-xs text-gray-500">Sound-off filed <PhtDateTime value={item.targetAt} preset="medium" /></p>
      )}

      <div className="mt-2" data-testid="request-effect">
        {preview.ok === true && !stale && (
          <ul className="list-disc space-y-0.5 pl-5 text-xs text-gray-800">
            {preview.preview.cells.map((c) => <li key={`${c.periodStart}-${c.periodEnd}`}>{effectLine(c)}</li>)}
          </ul>
        )}
        {preview.ok === 'pending' && (controls ? (
          <button
            type="button"
            aria-label={`Preview effect — ${tag}`}
            disabled={busy !== null}
            onClick={() => { void run('preview', loadPreview) }}
            className={cn(btn, 'border-gray-300 bg-white text-gray-800 hover:bg-gray-50', TAP_ALWAYS)}
          >
            {busy === 'preview' ? 'Checking…' : 'Preview effect'}
          </button>
        ) : (
          <p className="text-xs text-gray-500">Effect not loaded.</p>
        ))}
        {preview.ok === 'out_of_date' && <p role="status" className="text-xs text-amber-900">{REVIEW_ERRORS.requestOutOfDate}</p>}
        {stale && (timeValid
          ? <p role="status" className="text-xs text-gray-600">{CHECKING_TIME}</p>
          : <p role="alert" className="text-xs text-red-700">{REQUEST_INPUT_ERRORS.timeInvalid}</p>)}
        {preview.ok === false && !stale && <p role="alert" className="text-xs text-red-700">{notOpen ? REVIEW_ERRORS.noLonger : preview.message}</p>}
      </div>

      {controls && mode === 'idle' && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {showApprove && (
            <button
              type="button"
              aria-label={`Approve — ${tag}`}
              disabled={!canOpen}
              onClick={() => { setMode('approve'); setNote(''); setError(null) }}
              className={cn(btn, 'border-green-600 bg-green-600 font-medium text-white hover:bg-green-700', TAP_ALWAYS)}
            >
              Approve
            </button>
          )}
          {timed && showApprove && fingerprint === null && busy === null && (
            <button
              type="button"
              aria-label={`Approve with a different time — ${tag}`}
              onClick={() => { setMode('approve'); setNote(''); setError(null) }}
              className={cn(btn, 'border-green-600 bg-white text-green-800 hover:bg-green-50', TAP_ALWAYS)}
            >
              Approve with a different time
            </button>
          )}
          <button
            type="button"
            aria-label={`Reject — ${tag}`}
            disabled={busy !== null}
            onClick={openReject}
            className={cn(btn, 'border-red-300 bg-white text-red-700 hover:bg-red-50', TAP_ALWAYS)}
          >
            Reject
          </button>
          {soundoffLinks && (
            // tap-ok: inline data link, not an action control
            <Link href={`/dashboard/reports/securityassistant/soundoff/${item.soundoffId}`} className="text-xs text-blue-700 hover:underline">Open sound-off</Link>
          )}
        </div>
      )}

      {controls && mode !== 'idle' && (
        <form
          className="mt-2 space-y-2 rounded border border-gray-200 bg-white p-3"
          onSubmit={(e) => { e.preventDefault(); void (mode === 'approve' ? approve() : reject()) }}
        >
          {mode === 'approve' && timed && (
            <div>
              <label htmlFor={`${uid}-time`} className="block text-xs font-medium text-gray-700">Time to apply (Manila time)</label>
              <input
                id={`${uid}-time`}
                type="datetime-local"
                step={60}
                value={timeLocal}
                disabled={busy !== null}
                onChange={(e) => onTimeChange(e.target.value)}
                className={cn('block w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm', TAP_ALWAYS)}
              />
              {adjusted && <p className="mt-1 text-xs text-amber-900">The SA asked for <PhtDateTime value={item.proposedAt} preset="medium" />. You are approving a different time.</p>}
            </div>
          )}
          <label htmlFor={`${uid}-note`} className="block text-xs font-medium text-gray-700">
            {mode === 'approve' ? (adjusted ? 'Why is the time different? The SA will see this.' : 'Note for the SA (optional)') : 'Why is this being rejected? The SA will see this.'}
          </label>
          <textarea
            id={`${uid}-note`}
            value={note}
            maxLength={NOTE_MAX}
            rows={2}
            required={mode === 'approve' && adjusted}
            onChange={(e) => { setNote(e.target.value); setError(null) }}
            className={cn('block w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm', TAP_ALWAYS)}
          />
          <p className="text-right text-xs text-gray-500" aria-hidden="true">{note.length}/{NOTE_MAX}</p>
          <div className="flex flex-wrap gap-2">
            {mode === 'approve' ? (
              <button type="submit" disabled={!canApprove} aria-busy={busy === 'approve'} className={cn(btn, 'border-green-600 bg-green-600 font-medium text-white hover:bg-green-700', TAP_ALWAYS)}>
                {busy === 'approve' ? 'Applying…' : 'Approve and apply'}
              </button>
            ) : (
              <button type="submit" disabled={busy !== null || !note.trim()} aria-busy={busy === 'reject'} className={cn(btn, 'border-red-600 bg-red-600 font-medium text-white hover:bg-red-700', TAP_ALWAYS)}>
                {busy === 'reject' ? 'Sending…' : 'Send rejection'}
              </button>
            )}
            <button
              type="button"
              disabled={busy !== null}
              onClick={backToIdle}
              className={cn(btn, 'border-gray-300 bg-white text-gray-800 hover:bg-gray-50', TAP_ALWAYS)}
            >
              Not now
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}
    </li>
  )
}

export default function CorrectionRequests({ cards, highlightId = null, soundoffLinks = false }: {
  cards: RequestCard[]
  highlightId?: string | null
  soundoffLinks?: boolean
}) {
  // Decided cards are removed locally. A ref mirrors the set so two decisions landing close together both count (no stale closure).
  const removedRef = useRef<Set<string>>(new Set())
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const noteDecided = useNoteDecided()

  const visible = cards.filter((c) => !removed.has(c.item.id))

  async function refresh() {
    if (refreshing) return
    setRefreshing(true); setRefreshError(null)
    try {
      const r = await refreshCorrectionsLists()
      if ('error' in r) setRefreshError(r.error)
    } catch {
      addBreadcrumbLazy('action.rejected', 'sa-payroll:corrections-refresh')
      setRefreshError(REQUEST_ERRORS.network)
    } finally {
      setRefreshing(false)
    }
  }

  function onDecided(id: string, text: string) {
    noteDecided(id)   // our own decision is not a "change" for the page's self-refresh poll
    removedRef.current.add(id)
    setRemoved(new Set(removedRef.current))
    setNotice(text)
    // the last DECIDABLE card is done: refresh the other lists once (never the page the reviewer is standing on, per click). A card shown
    // without controls (view-only / own record) can never be decided here, so it must not hold the refresh back.
    if (cards.filter((c) => c.controls).every((c) => removedRef.current.has(c.item.id))) void refresh()
  }

  return (
    <div className="space-y-2">
      {notice && <p role="status" className="rounded border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-900">{notice}</p>}
      {removed.size > 0 && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
          <span>{REFRESH_HINT}</span>
          <button
            type="button"
            disabled={refreshing}
            aria-busy={refreshing}
            onClick={() => { void refresh() }}
            className={cn(btn, 'border-gray-300 bg-white text-gray-800 hover:bg-gray-50', TAP_ALWAYS)}
          >
            Refresh lists
          </button>
        </p>
      )}
      {refreshError && <p role="alert" className="text-xs text-red-700">{refreshError}</p>}
      {visible.length === 0 ? (
        removed.size > 0 && <p className="rounded-lg border border-gray-200 bg-white px-4 py-3 text-center text-sm text-gray-500">All requests here are decided.</p>
      ) : (
        <ul className="space-y-2">
          {visible.map((card) => (
            <RequestCardView key={card.item.id} card={card} highlighted={highlightId === card.item.id} soundoffLinks={soundoffLinks} onDecided={onDecided} />
          ))}
        </ul>
      )}
    </div>
  )
}
