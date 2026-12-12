'use client'

// components/reports/sa-payroll/SoundoffFixDialog.tsx
//
// The admin "Fix" dialog for one open duty (an unpaired Start or an orphan End): pick a correction, say why, PREVIEW the effect
// on every payroll period it touches, then Apply. Chrome matches components/arrival-soundoff/RecordArrivalModal.tsx (hand-rolled
// aria-modal, useFocusTrap for focus-in / restore-to-opener, Escape and backdrop dismiss, both blocked while a request runs).
//
// Rules this file keeps:
//  - CLIENT-SAFE imports only: types.ts, rules.ts (REASON_MAX), fix-options.ts, links.ts. Never fingerprint / canonical /
//    preview / commit / gate (they pull node:crypto or the service role). `npm run build` and client-boundary.test.ts guard it.
//  - NO clock reads at render: `nowMs` is a server-provided prop (defaults such as "Start + 1 h, clipped to now" use it).
//  - The time is typed as a Manila date + time and sent EXACTLY as typed (`YYYY-MM-DDTHH:mm`); the server converts. Every time
//    shown is PHT through <PhtDateTime>.
//  - Apply is only possible after a Preview, and ANY input change drops the preview, so a stale fingerprint can never be sent.
//  - Busy state is per button (aria-busy). No shared useTransition: nothing here freezes unrelated controls.
//  - A REJECTED server action (a deploy invalidated this tab's action ids, a network drop) never shows exception text: fixed
//    "<Verb> failed — check your connection and try again." + a breadcrumb + one safe refresh (Rule S, h34).
//  - SA mode (PR 4b: `wording="sa"` AND `submitRequest`): the Security Assistant asks for the fix. SA-worded options (sa-wording.ts),
//    no Preview button; instead (B2) a read-only "What this would change" block fed by `previewEffect` (SA-safe period / hour lines only,
//    debounced, never blocks Send), one "Send request" button that calls `submitRequest`.
//    The admin branch below is untouched by it. A rejected `submitRequest` shows the fixed network text and never refreshes.

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import Link from 'next/link'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isoToPhtLocal } from '@/lib/datetime/pht'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { formatAge } from '@/lib/sa-payroll/open-duty-shared'
import type { ClientPreview } from '@/lib/sa-payroll/corrections/client-preview'
import { fixOptionsFor } from '@/lib/sa-payroll/corrections/fix-options'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import { REQUEST_ERRORS, type RequestFailureCode } from '@/lib/sa-payroll/corrections/request-messages'
import { SA_PREVIEW_DEBOUNCE_MS, SA_PREVIEW_FAILED, saEffectLine, type SaEffectCell, type SaPreviewResult } from '@/lib/sa-payroll/corrections/sa-preview'
import { SA_DIALOG_COPY, SA_FIX_LABELS } from '@/lib/sa-payroll/corrections/sa-wording'
import { H, REASON_MAX } from '@/lib/sa-payroll/corrections/rules'
import type { CorrectionKind, OpenKind } from '@/lib/sa-payroll/corrections/types'
import {
  applySoundoffCorrection,
  applyWaitingCorrection,
  previewSoundoffCorrection,
  previewWaitingCorrection,
} from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'

export type FixTarget = {
  soundoffId: string
  saName: string
  kind: OpenKind
  /** The open sound-off's own instant (ISO). */
  at: string
  /** Computed on the server by splitOnDutyNow (the engine's structural test); the dialog does no age math of its own. */
  onDutyNow: boolean
}

export type FixApplied = {
  windows: { start: string; end: string }[]
  kind: CorrectionKind
  /** From the preview, so the host can build correctionsHref({ sa, soundoff }) for a Trash fix (the sound-off page is gone). */
  saId: string
  soundoffId: string
}

type Stored = { kind: CorrectionKind; proposedLocal: string | null; reason: string }
type Busy = 'preview' | 'apply' | 'send' | null
type Problem = { text: string; waitingCorrectionId?: string }
type Effect = { status: 'idle' } | { status: 'loading' } | { status: 'ok'; cells: SaEffectCell[] } | { status: 'note'; text: string } | { status: 'failed' }

const PROMPT_LINE = 'text-sm text-gray-700'
/** Admin wording for the time pair: neutral labels, not the SA-voice "I forgot my End…" prompt. */
const ADMIN_TIME_LABEL: Partial<Record<CorrectionKind, string>> = {
  add_end: 'End time (Manila)', add_start: 'Start time (Manila)', correct_time: 'Corrected time (Manila)',
}
const FIELD = `mt-1 block w-full rounded border border-gray-300 text-base md:text-sm py-1.5 px-2 ${TAP_ALWAYS}`

/** The seed for a time kind's date + time pair. Add End: Start + 1 h, never later than now. Add Start: End - 1 h. Correct: as it is. */
function seedLocal(kind: CorrectionKind, at: string, nowMs: number): string {
  const atMs = Date.parse(at)
  if (!Number.isFinite(atMs)) return ''
  const ms = kind === 'add_end' ? Math.min(atMs + H, nowMs) : kind === 'add_start' ? atMs - H : atMs
  return isoToPhtLocal(new Date(ms).toISOString())
}
const splitLocal = (local: string): [string, string] => {
  const [d = '', t = ''] = local.split('T')
  return [d, t]
}
/** Signed hours, one decimal. The sign is chosen AFTER rounding, so a tiny negative reads "+0.0 h", never "−0.0 h". */
const hoursText = (mins: number) => {
  const h = Math.round(mins / 6) / 10
  return `${h < 0 ? '−' : '+'}${Math.abs(h).toFixed(1)} h`
}

/** What `submitRequest` (SA mode) resolves to: the fixed-string failure (with a code the host reacts to) or the stored request. */
export type SubmitRequestResult = { error: string; code?: RequestFailureCode } | { ok: true; correctionId: string; requestedAt: string }

export default function SoundoffFixDialog({
  target, nowMs, wording = 'admin', onClose, resume, onApplied, submitRequest, onRequested, previewEffect,
}: {
  target: FixTarget
  /** Server-provided "now" (epoch ms): the only clock this dialog uses. */
  nowMs: number
  /** 4a wires 'admin' only; 'sa' is the 4b seam. */
  wording?: 'admin' | 'sa'
  onClose: () => void
  /** Retry from the Corrections page: kind / time / reason come from the STORED request (read-only); Preview and Apply use the waiting-request actions. */
  resume?: { correctionId: string }
  onApplied?: (r: FixApplied) => void
  /** SA mode (with `wording="sa"`): send the request instead of previewing / applying. The host owns the action call and its error handling. */
  submitRequest?: (i: { kind: CorrectionKind; proposedLocal: string | null; reason: string }) => Promise<SubmitRequestResult>
  /** SA mode: called with the stored request before `onClose` on success. */
  onRequested?: (r: { correctionId: string; requestedAt: string; kind: CorrectionKind }) => void
  /** SA mode: the read-only effect preview (no reason needed). Debounced here; a rejection shows the fixed retry text and never blocks Send. */
  previewEffect?: (i: { kind: CorrectionKind; proposedLocal: string | null }) => Promise<SaPreviewResult>
}) {
  const saMode = wording === 'sa' && submitRequest !== undefined
  const safeRefresh = useSafeRefresh()
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)
  const uid = useId()
  const titleId = `${uid}-title`

  const options = fixOptionsFor({ kind: target.kind, onDutyNow: resume ? false : target.onDutyNow }).options
  const initialKind = options[0]?.kind ?? 'trash'

  const [kind, setKind] = useState<CorrectionKind>(initialKind)
  const [date, setDate] = useState(() => splitLocal(options[0]?.needsTime ? seedLocal(initialKind, target.at, nowMs) : '')[0])
  const [time, setTime] = useState(() => splitLocal(options[0]?.needsTime ? seedLocal(initialKind, target.at, nowMs) : '')[1])
  const [reason, setReason] = useState('')
  const [preview, setPreview] = useState<ClientPreview | null>(null)
  const [stored, setStored] = useState<Stored | null>(null)
  const [busy, setBusy] = useState<Busy>(resume ? 'preview' : null)
  const [problem, setProblem] = useState<Problem | null>(null)
  // after a preview / apply settles, focus moves to the alert (a refusal) or the effect block, so keyboard and screen-reader users land on the result
  const problemRef = useRef<HTMLParagraphElement>(null)
  const effectRef = useRef<HTMLDivElement>(null)
  const focusWhenSettled = useRef(false)

  // what the form currently stands for (resume mode shows the stored request, read-only)
  const view = resume
    ? { kind: stored?.kind ?? null, local: stored?.proposedLocal ?? '', reason: stored?.reason ?? '' }
    : { kind, local: `${date}T${time}`, reason }
  const option = options.find((o) => o.kind === view.kind) ?? null
  const needsTime = option?.needsTime ?? false
  const proposedLocal = needsTime ? view.local : null
  const readOnly = Boolean(resume)
  const reasonOk = view.reason.trim().length > 0
  const timeOk = !needsTime || (readOnly ? view.local.length > 0 : date.length > 0 && time.length > 0)

  // Rule S: the action PROMISE rejected. Fixed words, breadcrumb, one repaint; the preview is gone because the outcome is unknown.
  const rejected = useCallback((verb: 'preview' | 'apply', err: unknown) => {
    addBreadcrumbLazy('action.rejected', `sa-payroll:correction-${verb}`)
    setPreview(null)
    setProblem({ text: actionFailureText(err, `${verb === 'preview' ? 'Preview' : 'Apply'} failed — check your connection and try again.`) })
    if (!isSignedOutRejection(err)) void safeRefresh()
  }, [safeRefresh])

  /** Resume mode: preview the STORED request. Returns the problem to show (if any); a refused preview still hands back the stored
   *  proposal. A REJECTED action propagates to the caller, which applies Rule S. */
  const fetchStored = useCallback(async (correctionId: string): Promise<Problem | null> => {
    const r = await previewWaitingCorrection({ correctionId })
    // The server answered (ok or a returned error): a stale connection-lost toast goes, and a refresh owed by an earlier rejection still runs (h34).
    if (noteServerReached()) void safeRefresh()
    if (r.stored) setStored(r.stored)
    if ('error' in r) { setPreview(null); return { text: r.error } }
    setPreview(r.preview)
    return null
  }, [safeRefresh])

  // Resume mode opens straight into the preview.
  const resumeId = resume?.correctionId
  useEffect(() => {
    if (!resumeId) return
    let live = true
    void (async () => {
      focusWhenSettled.current = true
      setBusy('preview')
      let p: Problem | null = null
      let threw = false
      let thrown: unknown
      try { p = await fetchStored(resumeId) } catch (e) { threw = true; thrown = e }
      if (!live) return
      if (threw) rejected('preview', thrown)
      else setProblem(p)
      setBusy(null)
    })()
    return () => { live = false }
  }, [resumeId, fetchStored, rejected])

  useEffect(() => {
    if (busy !== null || !focusWhenSettled.current) return
    focusWhenSettled.current = false
    const el = problemRef.current ?? effectRef.current
    el?.focus()
  }, [busy, problem, preview])

  // Escape closes + body-scroll lock while open (Escape ignored while a request is in flight).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy) onClose()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [busy, onClose])

  // any input change drops the preview (a stale fingerprint can never be applied) and the last message
  function touch() { setPreview(null); setProblem(null) }
  function pickKind(next: CorrectionKind) {
    if (readOnly || busy) return
    setKind(next)
    const o = options.find((x) => x.kind === next)
    const [d, t] = splitLocal(o?.needsTime ? seedLocal(next, target.at, nowMs) : '')
    setDate(d); setTime(t)
    touch()
  }

  const [effect, setEffect] = useState<Effect>({ status: 'idle' })
  const [effectTry, setEffectTry] = useState(0)   // bumped by "Try again"
  const effectKind = view.kind
  useEffect(() => {
    if (!saMode || !previewEffect || !effectKind || !timeOk) { setEffect({ status: 'idle' }); return }
    let live = true
    setEffect({ status: 'loading' })
    const timer = setTimeout(async () => {
      try {
        const r = await previewEffect({ kind: effectKind, proposedLocal })
        if (noteServerReached()) void safeRefresh() // the server answered: run a refresh owed by an earlier rejection
        if (!live) return
        setEffect('ok' in r ? { status: 'ok', cells: r.cells } : { status: 'note', text: r.error })
      } catch (e) {
        if (!live) return
        addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-sa-preview')
        setEffect({ status: 'failed' })
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    }, SA_PREVIEW_DEBOUNCE_MS)
    return () => { live = false; clearTimeout(timer) }
  }, [saMode, previewEffect, effectKind, timeOk, proposedLocal, effectTry, safeRefresh])

  async function runPreview() {
    if (busy || !view.kind || !reasonOk || !timeOk) return
    focusWhenSettled.current = true
    setBusy('preview'); setProblem(null); setPreview(null)
    try {
      if (resume) {
        const p = await fetchStored(resume.correctionId)
        if (p) setProblem(p)
      } else {
        const r = await previewSoundoffCorrection({ soundoffId: target.soundoffId, kind: view.kind, proposedLocal, reason: view.reason })
        if (noteServerReached()) void safeRefresh() // the server answered: run a refresh owed by an earlier rejection
        if ('error' in r) setProblem({ text: r.error })
        else setPreview(r.preview)
      }
    } catch (e) {
      rejected('preview', e)
    } finally {
      setBusy(null)
    }
  }
  /** SA mode: send the request. The host's wrapper turns failures into fixed strings; a rejection that still gets here shows the network text. */
  async function runSend() {
    if (busy || !submitRequest || !view.kind || !reasonOk || !timeOk) return
    setBusy('send'); setProblem(null)
    try {
      const r = await submitRequest({ kind: view.kind, proposedLocal, reason: view.reason })
      if ('ok' in r) {
        onRequested?.({ correctionId: r.correctionId, requestedAt: r.requestedAt, kind: view.kind })
        onClose()
        return
      }
      setProblem({ text: r.error })
    } catch {
      setProblem({ text: REQUEST_ERRORS.network })
    } finally {
      setBusy(null)
    }
  }
  async function runApply() {
    if (busy || !preview || !view.kind) return
    const fingerprint = preview.fingerprint
    focusWhenSettled.current = true
    setBusy('apply'); setProblem(null)
    try {
      const r = resume
        ? await applyWaitingCorrection({ correctionId: resume.correctionId, expectedFingerprint: fingerprint })
        : await applySoundoffCorrection({ soundoffId: target.soundoffId, kind: view.kind, proposedLocal, reason: view.reason, expectedFingerprint: fingerprint })
      if (noteServerReached()) void safeRefresh() // the server answered (ok or a returned error): run a refresh owed by an earlier rejection
      if ('ok' in r) {
        onApplied?.({ windows: r.windows, kind: preview.kind, saId: preview.saId, soundoffId: target.soundoffId })
        onClose()
        return
      }
      // a refused apply (conflict, "changed since you looked", already waiting …): the preview it carried is no longer good
      setPreview(null)
      setProblem({ text: r.error, waitingCorrectionId: r.waitingCorrectionId })
      if (resume) {
        // the request is still waiting: show what it would do NOW (the new preview), keeping the reason it was refused
        setBusy('preview')
        try {
          // a failed re-preview must not replace WHY the apply was refused (text and Corrections link stay); only the repaint is owed
          await fetchStored(resume.correctionId)
        } catch (e) {
          addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-preview')
          setPreview(null)
          if (!isSignedOutRejection(e)) void safeRefresh()
        }
      }
    } catch (e) {
      rejected('apply', e)
    } finally {
      setBusy(null)
    }
  }

  const ageText = formatAge(Math.max(0, nowMs - Date.parse(target.at)))
  const kindWord = target.kind === 'unpaired_start' ? 'Start' : 'End'
  const intro = wording === 'sa'
    ? `Ask for a correction to this ${kindWord}.`
    : `Fix this ${kindWord.toLowerCase()} for ${target.saName}.`

  return (
    <div
      // tap-ok: full-screen backdrop, not a thumb-reached control
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => { if (!busy) onClose() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-white rounded-lg shadow-xl max-w-lg w-full p-5 max-h-[90dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id={titleId} className="text-base font-semibold text-gray-900">
          {saMode ? SA_DIALOG_COPY.title : <>Fix open duty — <span className="font-bold">{target.saName}</span></>}
        </h3>
        <p className="mt-1 text-xs text-gray-500">
          {intro} {kindWord} filed <PhtDateTime value={target.at} preset="medium" />.
        </p>
        {resume && (
          <p className="mt-2 text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded p-2">
            This request is waiting. Check the effect below, then press Apply to finish it.
          </p>
        )}
        {!resume && !saMode && target.onDutyNow && (
          <p role="note" className="mt-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
            Started {ageText} ago — if the SA is still on shift this is not an error.
          </p>
        )}

        <div role="radiogroup" aria-label="Correction" className="mt-3 space-y-1">
          {options.map((o) => (
            <label key={o.kind} className={`flex items-center gap-2 text-sm text-gray-900 ${TAP_ALWAYS}`}>
              {/* tap-ok: the radio sits inside a label row that is itself 44px tall (TAP_ALWAYS), and the whole row is the target */}
              <input
                type="radio"
                name={`${uid}-kind`}
                value={o.kind}
                checked={view.kind === o.kind}
                onChange={() => pickKind(o.kind)}
                disabled={Boolean(busy) || readOnly}
              />
              <span>{saMode ? (SA_FIX_LABELS[target.kind][o.kind] ?? o.label) : o.label}</span>
            </label>
          ))}
        </div>

        {view.kind === 'trash' && (
          <p className="mt-2 text-xs text-gray-600">Moves to Trash — a super-admin can restore it.</p>
        )}
        {view.kind === 'mark_day_off' && (
          <p className="mt-2 text-xs text-gray-600">
            Turns this Start into a day off. An SA can have only one day off per day, so this is refused if they already have one.
          </p>
        )}

        {needsTime && (
          <div className="mt-3">
            {saMode
              ? null // the SA-worded radio label already says what the date and time are for ("… it was at …")
              : wording === 'sa'
              ? option?.prompt && <p className={PROMPT_LINE}>{option.prompt.replace('__', '')}</p>
              : view.kind && ADMIN_TIME_LABEL[view.kind] && <p className="text-xs font-medium text-gray-700">{ADMIN_TIME_LABEL[view.kind]}</p>}
            <div className="mt-1 grid grid-cols-2 gap-2">
              <div>
                <label htmlFor={`${uid}-date`} className="block text-xs font-medium text-gray-700">
                  Date <span className="text-gray-400">(Manila)</span>
                </label>
                <input
                  id={`${uid}-date`}
                  type="date"
                  value={readOnly ? splitLocal(view.local)[0] : date}
                  onChange={(e) => { setDate(e.currentTarget.value); touch() }}
                  readOnly={readOnly}
                  disabled={Boolean(busy)}
                  className={FIELD}
                />
              </div>
              <div>
                <label htmlFor={`${uid}-time`} className="block text-xs font-medium text-gray-700">
                  Time <span className="text-gray-400">(Manila)</span>
                </label>
                <input
                  id={`${uid}-time`}
                  type="time"
                  value={readOnly ? splitLocal(view.local)[1] : time}
                  onChange={(e) => { setTime(e.currentTarget.value); touch() }}
                  readOnly={readOnly}
                  disabled={Boolean(busy)}
                  className={FIELD}
                />
              </div>
            </div>
            {readOnly && preview?.proposedAt && (
              <p className="mt-1 text-xs text-gray-600">Proposed time: <PhtDateTime value={preview.proposedAt} preset="medium" /></p>
            )}
          </div>
        )}

        <label htmlFor={`${uid}-reason`} className="block mt-3 text-xs font-medium text-gray-700">
          Reason <span className="text-red-600">*</span>
        </label>
        <textarea
          id={`${uid}-reason`}
          value={view.reason}
          onChange={(e) => { setReason(e.currentTarget.value); touch() }}
          readOnly={readOnly}
          disabled={Boolean(busy)}
          maxLength={REASON_MAX}
          rows={3}
          className={FIELD}
          placeholder={saMode ? 'What happened, in a few words?' : 'Why is this being fixed? (kept in the audit trail)'}
        />
        <p className="mt-1 text-xs text-gray-400 text-right" aria-live="off">{view.reason.length}/{REASON_MAX}</p>

        {problem && (
          <p ref={problemRef} tabIndex={-1} role="alert" className="mt-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2">
            {problem.text}
            {problem.waitingCorrectionId && (
              <>
                {' '}
                <Link className={`inline-flex items-center underline font-medium ${TAP_ALWAYS}`} href={correctionsHref({ correction: problem.waitingCorrectionId })}>
                  Open it on the Corrections page
                </Link>
              </>
            )}
          </p>
        )}

        {saMode && previewEffect && effect.status !== 'idle' && (
          <div role="status" aria-label="What this would change" className="mt-3 rounded border border-gray-200 bg-gray-50 p-3">
            <p className="text-xs font-medium text-gray-700">What this would change</p>
            {effect.status === 'loading' && <p className="mt-1 text-xs text-gray-500">Checking…</p>}
            {effect.status === 'ok' && (
              <ul className="mt-1 space-y-0.5 text-sm text-gray-900">
                {effect.cells.map((c) => <li key={`${c.periodStart}|${c.periodEnd}`}>{saEffectLine(c)}</li>)}
              </ul>
            )}
            {effect.status === 'note' && <p className="mt-1 text-xs text-gray-700">{effect.text}</p>}
            {effect.status === 'failed' && (
              <p className="mt-1 text-xs text-red-700">
                {SA_PREVIEW_FAILED}{' '}
                <button type="button" onClick={() => setEffectTry((n) => n + 1)} className={`inline-flex items-center underline font-medium ${TAP_ALWAYS}`}>Try again</button>
              </p>
            )}
          </div>
        )}

        {saMode && <p className="mt-3 text-xs text-gray-600">{SA_DIALOG_COPY.note}</p>}

        {preview && (
          <div ref={effectRef} tabIndex={-1} role="status" className="mt-3 rounded border border-gray-200 bg-gray-50 p-3" aria-label="Effect of this fix">
            <p className="text-xs font-medium text-gray-700">
              Effect on {preview.saName}&apos;s payroll
              {preview.proposedAt && <> — <PhtDateTime value={preview.proposedAt} preset="medium" /></>}
            </p>
            <ul className="mt-1 space-y-0.5 text-sm text-gray-900">
              {preview.cells.map((c) => (
                <li key={`${c.periodStart}|${c.periodEnd}`}>
                  {c.periodCode ?? `${c.periodStart} – ${c.periodEnd}`}: {c.openBefore} → {c.openAfter} open duties, worked {hoursText(c.workedMinsAfter - c.workedMinsBefore)}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={Boolean(busy)}
            className={`px-3 py-1.5 rounded border border-gray-300 text-sm hover:bg-gray-50 ${TAP_ALWAYS}`}
          >
            Cancel
          </button>
          {saMode ? (
            <button
              type="button"
              onClick={runSend}
              aria-busy={busy === 'send'}
              disabled={Boolean(busy) || !view.kind || !reasonOk || !timeOk}
              className={`px-3 py-1.5 rounded text-sm text-white ${TAP_ALWAYS} ${busy || !reasonOk || !timeOk ? 'bg-gray-300 cursor-not-allowed' : 'bg-green-600 hover:bg-green-700'}`}
            >
              {busy === 'send' ? 'Sending…' : SA_DIALOG_COPY.submit}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={runPreview}
                aria-busy={busy === 'preview'}
                disabled={Boolean(busy) || !view.kind || !reasonOk || !timeOk}
                className={`px-3 py-1.5 rounded border border-gray-300 text-sm hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
              >
                {busy === 'preview' ? 'Checking…' : 'Preview effect'}
              </button>
              <button
                type="button"
                onClick={runApply}
                aria-busy={busy === 'apply'}
                disabled={Boolean(busy) || !preview}
                className={`px-3 py-1.5 rounded text-sm text-white ${TAP_ALWAYS} ${busy || !preview ? 'bg-gray-300 cursor-not-allowed' : 'bg-green-600 hover:bg-green-700'}`}
              >
                {busy === 'apply' ? 'Applying…' : 'Apply fix'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
