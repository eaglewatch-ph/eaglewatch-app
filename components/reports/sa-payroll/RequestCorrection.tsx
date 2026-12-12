'use client'

// components/reports/sa-payroll/RequestCorrection.tsx
//
// The Security Assistant's side of a sound-off correction request (PR 4b): the per-duty control ("Request a correction" / the
// waiting line + Cancel / the declined note) and the day-marker chooser.
//
// ONE state mechanism: <RequestStatesProvider> owns a map { soundoffId -> SoundoffRequestState }; every control reads it
// (useRequestState) and writes it (set). The refusal panel row, the callout row and the day-marker chooser for one sound-off are
// three views of the same entry, so a request sent from one shows in the others at once. There is NO router.refresh() and no
// revalidatePath of this page on SUCCESS: the lifted state is the truth (never refresh a heavy page just rendered). The ONE refresh
// is Rule S on a REJECTED action (a lost response: the request may or may not have been saved), and the provider adopts the fresh
// server data that refresh brings (see RequestStatesProvider).
//
// Rules this file keeps:
//  - Busy state is per control (aria-busy); no shared useTransition.
//  - Every awaited server action is wrapped try / catch / finally: a REJECTED action (a deploy invalidated the action id, a network
//    drop) shows REQUEST_ERRORS.network, never the exception's text (Rule S), adds an action.rejected breadcrumb, repaints once with
//    router.refresh() (the request may have been saved before the response was lost), and the busy flag is always cleared.
//  - Every date shown is PHT, built from the PHT calendar day of the instant (no host-timezone formatting).
//  - CLIENT-SAFE imports only. The two actions are 'use server' modules, imported directly.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { dayMonthPht } from '@/lib/datetime/day-month-pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { REQUEST_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'
import { requestStatesKey, type SoundoffRequestState } from '@/lib/sa-payroll/corrections/request-state'
import type { CorrectionKind } from '@/lib/sa-payroll/corrections/types'
import { cancelCorrectionRequest, previewMyCorrection, requestSoundoffCorrection } from '@/app/dashboard/reports/securityassistant/payroll/correction-request-actions'
import type { SaPreviewResult } from '@/lib/sa-payroll/corrections/sa-preview'
import SoundoffFixDialog, { type SubmitRequestResult } from './SoundoffFixDialog'

export type RequestableDuty = { id: string; kind: 'unpaired_start' | 'orphan_end'; at: string; workDate: string }

const NONE: SoundoffRequestState = { state: 'none' }
const OWN_UNKNOWN_TITLE = "Couldn't confirm this is your record — reload"
const REQUESTS_UNKNOWN_TITLE = "Couldn't check your requests — reload"

type Ctx = {
  states: Record<string, SoundoffRequestState>
  setState: (soundoffId: string, next: SoundoffRequestState) => void
  requestsKnown: boolean
  ownKnown: boolean
  canRequest: boolean
  saName: string
  nowMs: number
}
const RequestStatesContext = createContext<Ctx | null>(null)

export function RequestStatesProvider({
  initial, requestsKnown, canRequest, ownKnown, saName, nowMs, children,
}: {
  /** One entry per sound-off that has a state; a sound-off with none is ABSENT. Local changes come from `set`; when the server sends DIFFERENT data (after a revalidating action elsewhere on the page, or the Rule S refresh) the provider adopts it - no remount, so the grid keeps its state. */
  initial: Record<string, SoundoffRequestState>
  /** false when the waiting / declined read failed: the controls render disabled instead of claiming "no request". */
  requestsKnown: boolean
  /** The viewer is the SA whose page this is, on a period that is not locked (the only person who may send or cancel). false with `ownKnown` true = "not the SA": the controls render nothing at all. */
  canRequest: boolean
  /** false when the own-record lookup failed (we cannot tell whether the viewer is the SA): the controls render disabled. */
  ownKnown: boolean
  saName: string
  /** The server render's clock (getRequestNow()): the dialog's "Add End" default is clipped to it. Plain data. */
  nowMs: number
  children: ReactNode
}) {
  const [states, setStates] = useState(initial)
  // Adopt fresh server data when (and only when) its CONTENT changed: derived-state-from-props, done during render so no stale frame paints.
  const initialKey = requestStatesKey(initial)
  const [seenKey, setSeenKey] = useState(initialKey)
  if (seenKey !== initialKey) {
    setSeenKey(initialKey)
    setStates(initial)
  }
  const setState = useCallback((soundoffId: string, next: SoundoffRequestState) => {
    setStates((cur) => ({ ...cur, [soundoffId]: next }))
  }, [])
  const value = useMemo<Ctx>(
    () => ({ states, setState, requestsKnown, ownKnown, canRequest, saName, nowMs }),
    [states, setState, requestsKnown, ownKnown, canRequest, saName, nowMs],
  )
  return <RequestStatesContext.Provider value={value}>{children}</RequestStatesContext.Provider>
}

/** Whether the viewer may send / cancel requests on this page (the red day marker only becomes a button for them). */
export function useCanRequest(): boolean {
  const ctx = useContext(RequestStatesContext)
  if (!ctx) throw new Error('useCanRequest must be used inside <RequestStatesProvider>')
  return ctx.canRequest
}

export function useRequestState(soundoffId: string): {
  state: SoundoffRequestState
  canRequest: boolean
  requestsKnown: boolean
  ownKnown: boolean
  saName: string
  nowMs: number
  set: (next: SoundoffRequestState) => void
} {
  const ctx = useContext(RequestStatesContext)
  if (!ctx) throw new Error('useRequestState must be used inside <RequestStatesProvider>')
  const { states, setState, requestsKnown, ownKnown, canRequest, saName, nowMs } = ctx
  const set = useCallback((next: SoundoffRequestState) => setState(soundoffId, next), [setState, soundoffId])
  return { state: states[soundoffId] ?? NONE, canRequest, requestsKnown, ownKnown, saName, nowMs, set }
}

const kindWords = (kind: RequestableDuty['kind']) => (kind === 'unpaired_start' ? 'Start with no End' : 'End with no Start')
/** "Start with no End — 6 May 8:10 AM": the one name a duty goes by in aria-labels and in the chooser. */
const dutyName = (d: RequestableDuty) => {
  // day-first like the waiting line ("6 May 8:10 AM"); the time half is the engine-stable formatter's, after its ", " joiner (monthDay = "May 6, 8:10 AM")
  const full = formatPhtDateTime(d.at, 'monthDay')
  const day = dayMonthPht(d.at)
  return day ? `${kindWords(d.kind)} — ${day} ${full.slice(full.indexOf(', ') + 2)}` : kindWords(d.kind)
}

/** Why the controls are disabled (null = they are usable). The own-record failure wins: it also explains an unreadable request list. */
function blockedTitle(c: { ownKnown: boolean; requestsKnown: boolean }): string | null {
  return !c.ownKnown ? OWN_UNKNOWN_TITLE : !c.requestsKnown ? REQUESTS_UNKNOWN_TITLE : null
}

const BTN = `px-3 py-1.5 rounded border text-sm disabled:opacity-50 disabled:cursor-not-allowed ${TAP_ALWAYS}`

/** "Declined 3 Oct: <note>" - the date and the note are each left out when unknown. */
function declinedText(s: { decidedAt: string | null; note: string | null }): string {
  const day = dayMonthPht(s.decidedAt)
  return `Declined${day ? ` ${day}` : ''}${s.note ? `: ${s.note}` : ''}`
}

/** The SA dialog for one duty plus the wrapper that turns the action's outcome into state. */
function RequestDialog({ duty, onClose }: { duty: RequestableDuty; onClose: () => void }) {
  const { saName, nowMs, set } = useRequestState(duty.id)
  const safeRefresh = useSafeRefresh()
  const submit = useCallback(async (i: { kind: CorrectionKind; proposedLocal: string | null; reason: string }): Promise<SubmitRequestResult> => {
    try {
      const r = await requestSoundoffCorrection({ soundoffId: duty.id, ...i })
      // The action returned (ok or a returned error): the server answered, so a stale connection-lost toast goes (h34).
      // The action revalidates the admin surfaces, not this page, so whatever it returned, a recovery refresh owed by an earlier rejected action runs.
      if (noteServerReached()) void safeRefresh()
      if ('ok' in r) return { ok: true, correctionId: r.correctionId, requestedAt: r.requestedAt }
      // someone (another tab, a double click) already has a request waiting: this control stops offering Request; a reload shows the real line
      if (r.code === 'already_waiting') set({ state: 'stale', why: 'waiting' })
      return { error: r.error, code: r.code }
    } catch (e) {
      // Rule S: the response was lost - the request may have been saved. Fixed words, a breadcrumb, one repaint from the server.
      addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-request')
      if (!isSignedOutRejection(e)) void safeRefresh()
      return { error: actionFailureText(e, REQUEST_ERRORS.network), code: 'other' }
    }
  }, [duty.id, set, safeRefresh])
  const previewEffect = useCallback(async (i: { kind: CorrectionKind; proposedLocal: string | null }): Promise<SaPreviewResult> => {
    const r = await previewMyCorrection({ soundoffId: duty.id, ...i })
    return 'ok' in r ? { ok: true, cells: r.cells } : { error: r.error }
  }, [duty.id])
  // a rejection is deliberately NOT caught here: the dialog's effect applies Rule S
  const onRequested = useCallback((r: { correctionId: string; requestedAt: string; kind: CorrectionKind }) => {
    set({ state: 'pending', correctionId: r.correctionId, requestedAt: r.requestedAt, kind: r.kind })
  }, [set])
  return (
    <SoundoffFixDialog
      target={{ soundoffId: duty.id, saName, kind: duty.kind, at: duty.at, onDutyNow: false }}
      nowMs={nowMs}
      wording="sa"
      submitRequest={submit}
      onRequested={onRequested}
      previewEffect={previewEffect}
      onClose={onClose}
    />
  )
}

export default function RequestCorrection({ duty }: { duty: RequestableDuty }) {
  const rs = useRequestState(duty.id)
  const safeRefresh = useSafeRefresh()
  const { state, canRequest, ownKnown, set } = rs
  const [open, setOpen] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lineRef = useRef<HTMLParagraphElement>(null)
  const focusLine = useRef(false)

  // after a request is sent, the Request button is gone: move focus to the waiting line so keyboard users do not land on <body>.
  // A dialog that closed WITHOUT sending clears the intent, so a request that arrives later (another control for the same
  // duty) cannot steal focus.
  useEffect(() => {
    if (state.state === 'pending' && focusLine.current) {
      focusLine.current = false
      lineRef.current?.focus()
    } else if (!open) {
      focusLine.current = false
    }
  }, [state.state, open])

  if (!duty.id) return null // a duty with no sound-off id cannot be targeted (the caller already guards; this is the backstop)

  const blocked = blockedTitle(rs)
  const name = dutyName(duty)

  async function doCancel() {
    if (cancelling || state.state !== 'pending') return
    setCancelling(true); setError(null)
    try {
      const r = await cancelCorrectionRequest({ correctionId: state.correctionId })
      // The server answered (ok, handled or a returned error): a stale connection-lost toast goes (h34). The action revalidates the admin surfaces, not
      // this page, so a recovery refresh owed by an earlier rejected action runs whatever the result was.
      if (noteServerReached()) void safeRefresh()
      if ('ok' in r) {
        set({ state: 'none' })
      } else if (r.code === 'handled') {
        set({ state: 'stale', why: 'decided' }) // the reviewer decided meanwhile: nothing here can be cancelled any more
      } else {
        setError(r.error)
      }
    } catch (e) {
      // Rule S: the response was lost - the cancel may have gone through. Fixed words, a breadcrumb, one repaint from the server.
      addBreadcrumbLazy('action.rejected', 'sa-payroll:correction-cancel')
      setError(actionFailureText(e, REQUEST_ERRORS.network))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setCancelling(false)
      setConfirmOpen(false)
    }
  }

  const errorLine = error && (
    <p role="alert" className="mt-1 text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2">{error}</p>
  )

  if (state.state === 'stale') {
    return (
      <div>
        <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2">
          {state.why === 'waiting' ? REQUEST_ERRORS.alreadyWaitingReload : REQUEST_ERRORS.alreadyDecidedReload}{' '}
          {/* a plain anchor to the same URL: a full reload is the point (the page's server data is what is stale) */}
          <a href="" className={`inline-flex items-center underline font-medium ${TAP_ALWAYS}`}>Reload</a>
        </p>
      </div>
    )
  }

  if (state.state === 'pending') {
    const day = dayMonthPht(state.requestedAt)
    return (
      <div>
        <p ref={lineRef} tabIndex={-1} className="text-sm text-gray-700">
          {`Correction requested${day ? ` ${day}` : ''} — waiting for review`}
        </p>
        {(canRequest || !ownKnown) && (
          <>
            <button
              type="button"
              onClick={() => { setError(null); setConfirmOpen(true) }}
              disabled={cancelling || blocked !== null}
              title={blocked ?? undefined}
              aria-busy={cancelling}
              aria-label={`Cancel request — ${name}`}
              className={`${BTN} border-gray-300 text-gray-800 hover:bg-gray-50`}
            >
              Cancel request
            </button>
            <ConfirmActionDialog
              open={confirmOpen}
              onOpenChange={setConfirmOpen}
              title="Cancel this request?"
              description="The reviewer will no longer see it. You can send a new request afterwards."
              confirmLabel="Yes, cancel it"
              pendingLabel="Cancelling…"
              pending={cancelling}
              onConfirm={() => { void doCancel() }}
            />
          </>
        )}
        {errorLine}
      </div>
    )
  }

  // none | declined
  // The viewer is known NOT to be the SA (or the period is locked): read-only, never a button - not even a disabled one. Only an
  // unconfirmed viewer (the own lookup failed) falls through to the disabled "couldn't confirm" button below.
  if (!canRequest && ownKnown) {
    return state.state === 'declined' ? <p className="text-sm text-gray-700">{declinedText(state)}</p> : null
  }
  return (
    <div>
      {state.state === 'declined' && <p className="text-sm text-gray-700">{declinedText(state)}</p>}
      <button
        type="button"
        onClick={() => { setError(null); focusLine.current = true; setOpen(true) }}
        disabled={blocked !== null}
        title={blocked ?? undefined}
        aria-label={`Request a correction — ${name}`}
        className={`${BTN} border-blue-300 text-blue-800 hover:bg-blue-50`}
      >
        Request a correction
      </button>
      {open && <RequestDialog duty={duty} onClose={() => setOpen(false)} />}
      {errorLine}
    </div>
  )
}

/**
 * The red-dot chooser: which of this day's open duties does the SA want to ask about? One requestable duty opens the dialog straight
 * away; otherwise each duty is listed with its own control (Request button, or the waiting / declined line), all reading the same
 * provider as the panel and callout rows.
 */
export function RequestCorrectionLauncher({ duties, onClose }: { duties: RequestableDuty[]; onClose: () => void }) {
  const ctx = useContext(RequestStatesContext)
  if (!ctx) throw new Error('RequestCorrectionLauncher must be used inside <RequestStatesProvider>')
  const usable = duties.filter((d) => d.id)
  const requestable = (d: RequestableDuty) => {
    const s = ctx.states[d.id]?.state ?? 'none'
    return ctx.canRequest && blockedTitle(ctx) === null && (s === 'none' || s === 'declined')
  }
  const only = usable.length === 1 ? usable[0] : undefined
  if (only && requestable(only)) return <RequestDialog duty={only} onClose={onClose} />
  return <Chooser duties={usable} onClose={onClose} />
}

/** The chooser renders below the whole grid, so on open it scrolls into view and takes focus (keyboard / screen-reader users land on it, not on the marker they just left). */
function Chooser({ duties, onClose }: { duties: RequestableDuty[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.scrollIntoView?.({ block: 'nearest' })   // optional call: jsdom has no layout
  }, [])
  return (
    <div ref={ref} tabIndex={-1} role="group" aria-label="Choose which sound-off to ask about" className="rounded border border-gray-200 bg-white p-3 space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">
      <p className="text-sm font-medium text-gray-900">Which one needs a correction?</p>
      <ul className="space-y-3">
        {duties.map((d) => (
          <li key={d.id}>
            <p className="text-sm text-gray-900">{dutyName(d)}</p>
            <RequestCorrection duty={d} />
          </li>
        ))}
      </ul>
      <button type="button" onClick={onClose} className={`${BTN} border-gray-300 text-gray-800 hover:bg-gray-50`}>Close</button>
    </div>
  )
}
