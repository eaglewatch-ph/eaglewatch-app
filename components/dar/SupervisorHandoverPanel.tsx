'use client'
// components/dar/SupervisorHandoverPanel.tsx
//
// Handover notes for the DC portal. Same data shape as the admin form's
// handover panel but with its own debounced save (since the DC portal
// flows save-as-you-go rather than batching into a single submit).
//
// flush() (spec §17.5.3) cancels both pending debounce timers, firing an
// immediate save for whichever shift had one pending, and awaits any timer-
// fired OR blur-fired save already in flight — so the filing step always
// reads back the note it is about to send as a segment, never a stale one.
//
// P1-4 (Codex): saves for the SAME shift are serialized through a promise
// queue (dsQueue/nsQueue below), not tracked by a single "latest" ref. The
// original shape (`dsInFlight.current = promise`) is overwritten by every
// new fireSave call, so if save A is still pending when blur or flush starts
// save B, flush only ever awaits B — A can then resolve AFTER B and its
// unconditional upsert silently overwrites the accepted correction. The
// queue makes that impossible: a save never starts until every save fired
// before it for that shift has settled, so two saves for one shift are never
// in flight at once, regardless of how slow either one is. `readOnly`
// (disabling both textareas while the step is open) is what stops a NEW save
// from being queued during flush()'s drain; a failed save's error is
// surfaced (rejects, not swallowed) rather than silently treated as settled.
//
// Codex P2 finding 2: a `{ error }` outcome is a NORMAL save result
// (lib/dar/save-handover.ts:63 returns it deliberately, e.g. a stale-note
// conflict), not an exceptional one — so the queue must not FORGET it just
// because the rejected promise settles. Before this fix, `thisSave`'s
// `.finally()` cleared `queueRef.current` to null the instant a failed save
// settled, with nothing tracking that the shift's on-screen text was never
// actually persisted. If that settling happened BEFORE flush() ever ran
// (e.g. the failure landed seconds earlier, well before the writer opened
// the filing step), flush() read `queueRef.current` as idle and resolved
// immediately — the filing step then sent a segment for text that was never
// saved, with no sign anything was wrong. `dsFailed`/`nsFailed` below retain
// the failed shift's notes until a LATER *successful* save for that shift
// supersedes them; flush() retries a retained failure once and rejects
// (never silently resolves) if the retry fails too — the filing step is
// expected to catch that rejection and skip that shift's handover segment
// with a visible message, rather than filing against unsaved text.

// Filing step (3b, Task 10): the handle also carries readSaved() (a PURE read of what is already persisted — it never
// calls an action, because Next queues every Server Action behind its predecessor and an optional one could hold the
// submit), applyNotes()/markSubmitted() and suspend()/resume() (cancel an ARMED debounce without dispatching it while
// the check runs; resume() then saves the still-unsaved text immediately). It is registered on the caller's ref AND in the SupervisorDarScope, so the sibling DARMobileCards
// can reach it. flush() is unchanged and is no longer used by the grammar path.

import { useState, useRef, useImperativeHandle, forwardRef } from 'react'
import { saveHandoverNote } from '@/lib/dar/save-handover'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useSupervisorDarScope } from './supervisor-dar-scope'

type Initial = { shift: 'DS' | 'NS'; notes: string }

type Props = {
  detachmentId: string
  workDate: string
  initial: Initial[]
  /** True while the filing step is open — both textareas are read-only so no
   *  new edit/timer/save can start between flush() and the segments being sent. */
  readOnly?: boolean
}

type Shift = 'DS' | 'NS'

export type SupervisorHandoverPanelHandle = {
  flush: () => Promise<void>
  /** PURE read — never calls an action. `saved` is the last text known persisted; `unsettled` = a timer is armed, a save is queued/in flight, a failed save is retained, or the screen differs from `saved`. */
  readSaved: () => { saved: Record<Shift, string>; unsettled: Record<Shift, boolean>; loaded: Record<Shift, string> }
  read: () => { values: Record<Shift, string>; loaded: Record<Shift, string> }
  /** Put an already-saved (accepted) note on screen and in `saved` WITHOUT arming an autosave. */
  applyNotes: (shift: Shift, notes: string) => void
  /** For each shift flagged true the current text is KNOWN persisted and filed — it becomes the "only changed text" baseline. */
  markSubmitted: (persisted: Partial<Record<Shift, boolean>>) => void
  /** Cancel an armed debounce WITHOUT dispatching it and hold further dispatch (blur included); the text stays and stays unsettled. Already-dispatched saves are untouched. */
  suspend: () => void
  /** Lift the hold and save every shift whose text is still unsaved, immediately. */
  resume: () => void
}

const DEBOUNCE_MS = 4000

export const SupervisorHandoverPanel = forwardRef<SupervisorHandoverPanelHandle, Props>(
  function SupervisorHandoverPanel({ detachmentId, workDate, initial, readOnly }, ref) {
    const ds = initial.find((h) => h.shift === 'DS')?.notes ?? ''
    const ns = initial.find((h) => h.shift === 'NS')?.notes ?? ''
    const scope = useSupervisorDarScope()
    // An explicit prop wins; otherwise the scope (the submit locks the panel while it runs).
    const locked = readOnly ?? scope?.locked ?? false
    const [dsValue, setDsValue] = useState(ds)
    const [nsValue, setNsValue] = useState(ns)
    // Mirrors: the handle must never read a stale closure (a re-render can lag a type-then-read).
    const dsValueRef = useRef(ds)
    const nsValueRef = useRef(ns)
    const loadedRef = useRef<Record<Shift, string>>({ DS: ds, NS: ns })
    // The last text known PERSISTED (initially the stored notes) — updated by a successful save or applyNotes.
    const savedRef = useRef<Record<Shift, string>>({ DS: ds, NS: ns })
    const [dsStatus, setDsStatus] = useState<{ saving: boolean; error: string | null; savedAt: number | null }>({ saving: false, error: null, savedAt: null })
    const [nsStatus, setNsStatus] = useState<{ saving: boolean; error: string | null; savedAt: number | null }>({ saving: false, error: null, savedAt: null })
    const dsTimer = useRef<NodeJS.Timeout | null>(null)
    const nsTimer = useRef<NodeJS.Timeout | null>(null)
    // The TAIL of each shift's save queue — null means idle (nothing queued
    // or in flight). See the P1-4 note above the component's header comment.
    const dsQueue = useRef<Promise<void> | null>(null)
    const nsQueue = useRef<Promise<void> | null>(null)
    // Codex P2 finding 2: the latest FAILED save's notes for each shift,
    // retained across the failed promise settling — cleared ONLY when a
    // later successful save for that same shift supersedes it. See the
    // finding-2 note above the component's header comment.
    const dsFailed = useRef<{ notes: string } | null>(null)
    const nsFailed = useRef<{ notes: string } | null>(null)

    const fireSave = (shift: 'DS' | 'NS', notes: string): Promise<void> => {
      const setStatus = shift === 'DS' ? setDsStatus : setNsStatus
      const queueRef = shift === 'DS' ? dsQueue : nsQueue
      const failedRef = shift === 'DS' ? dsFailed : nsFailed
      setStatus({ saving: true, error: null, savedAt: null })
      // Retained until a LATER successful save for this shift supersedes it —
      // a failed save is never forgotten just because its promise settles
      // (Codex P2 finding 2). THIS save's notes always replace any older
      // retained failure, so flush() can only ever retry the NEWEST failed
      // text, never an older one (Codex recheck finding 1).
      const markFailed = (message: string): never => {
        setStatus({ saving: false, error: message, savedAt: null })
        failedRef.current = { notes }
        throw new Error(message) // surfaced to flush()'s caller, not swallowed
      }
      const run = (): Promise<void> =>
        saveHandoverNote({ detachmentId, workDate, shift, notes }).then(
          (res) => {
            // An { error } outcome is a normal save result (stale-note conflict).
            if ('error' in res) markFailed(res.error)
            setStatus({ saving: false, error: null, savedAt: Date.now() })
            failedRef.current = null
            savedRef.current[shift] = notes.trim()
          },
          // Codex recheck finding 1: a REJECTED action (network drop, or a
          // deploy invalidated the action id baked into this tab — see
          // CLAUDE.md "Server actions are the mirror image: they REJECT") is
          // a failed save too. Without this handler the rejection skipped
          // `failedRef`, the queue cleared, and flush() resolved over unsaved
          // on-screen text (or, with an older { error } still retained,
          // retried the OLDER text).
          () => markFailed('Could not save the handover note — check your connection and try again.'),
        )
      const prior = queueRef.current
      // A prior FAILURE must not wedge the queue (the next save still runs);
      // only a prior save's ORDER is preserved, via chaining `run` onto it.
      const thisSave: Promise<void> = prior ? prior.catch(() => {}).then(run) : run()
      queueRef.current = thisSave
      thisSave.catch(() => {}).finally(() => {
        if (queueRef.current === thisSave) queueRef.current = null
      })
      return thisSave
    }

    // Codex P2 finding 2: awaits whatever is currently queued/in-flight for
    // this shift (tolerating its rejection here — a failure is inspected via
    // `failedRef` below, never lost by throwing out of this await before the
    // retry runs), then — if a failure is STILL outstanding for this shift
    // (whether it settled just now or well before flush() was ever called) —
    // retries ONCE with the failed save's own text and lets that retry's
    // rejection propagate if it fails again.
    const drainShift = async (
      queueRef: { current: Promise<void> | null },
      failedRef: { current: { notes: string } | null },
      shift: 'DS' | 'NS',
    ): Promise<void> => {
      await (queueRef.current ?? Promise.resolve()).catch(() => {})
      if (!failedRef.current) return
      const retryNotes = failedRef.current.notes
      await fireSave(shift, retryNotes)
    }

    // Suspension (recheck 2, item 1): a locked panel only DISABLES its controls — an already-armed debounce would still
    // fire mid-check and queue a Server Action AHEAD of the submit. suspend() clears it; resume() saves the unsaved text at once.
    const suspendedRef = useRef(false)
    const pendingResume = useRef<Record<Shift, boolean>>({ DS: false, NS: false })
    const armSave = (shift: Shift, val: string) => {
      const timer = shift === 'DS' ? dsTimer : nsTimer
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => { timer.current = null; fireSave(shift, val) }, DEBOUNCE_MS)
    }

    const onChange = (shift: Shift, val: string) => {
      if (shift === 'DS') { dsValueRef.current = val; setDsValue(val) }
      else { nsValueRef.current = val; setNsValue(val) }
      if (suspendedRef.current) { pendingResume.current[shift] = true; return }
      armSave(shift, val)
    }

    const onBlur = (shift: Shift) => {
      if (suspendedRef.current) { pendingResume.current[shift] = true; return }
      const timer = shift === 'DS' ? dsTimer.current : nsTimer.current
      if (timer) { clearTimeout(timer); if (shift === 'DS') dsTimer.current = null; else nsTimer.current = null }
      fireSave(shift, shift === 'DS' ? dsValue : nsValue)
    }

    const makeHandle = (): SupervisorHandoverPanelHandle => ({
      flush: async () => {
        // Fire whichever shift has a pending debounce timer (unchanged from
        // before); anything already in flight (blur-fired, or a save queued
        // behind it) is picked up by reading the queue TAIL below, never by
        // a separate "in flight" ref that a newer save could overwrite.
        if (dsTimer.current) { clearTimeout(dsTimer.current); dsTimer.current = null; fireSave('DS', dsValue) }
        if (nsTimer.current) { clearTimeout(nsTimer.current); nsTimer.current = null; fireSave('NS', nsValue) }
        // Drains the WHOLE queue, not just its current tail: because fireSave
        // chains a new save onto the queue's prior tail, awaiting the tail
        // transitively awaits everything queued before it too. A rejection
        // (a failed save) propagates out of flush() rather than being
        // silently treated as settled. Codex P2 finding 2: `drainShift` also
        // consults `dsFailed`/`nsFailed` AFTER that await, so a failure that
        // settled — and cleared the queue — well before flush() was ever
        // called is retried once here rather than being silently missed.
        await Promise.all([
          drainShift(dsQueue, dsFailed, 'DS'),
          drainShift(nsQueue, nsFailed, 'NS'),
        ])
      },
      readSaved: () => {
        const val = { DS: dsValueRef.current, NS: nsValueRef.current }
        const timers = { DS: dsTimer.current, NS: nsTimer.current }
        const queues = { DS: dsQueue.current, NS: nsQueue.current }
        const failed = { DS: dsFailed.current, NS: nsFailed.current }
        const unsettled = (shift: Shift) =>
          timers[shift] !== null || queues[shift] !== null || failed[shift] !== null || val[shift].trim() !== savedRef.current[shift].trim()
        return { saved: { ...savedRef.current }, unsettled: { DS: unsettled('DS'), NS: unsettled('NS') }, loaded: { ...loadedRef.current } }
      },
      read: () => ({ values: { DS: dsValueRef.current, NS: nsValueRef.current }, loaded: { ...loadedRef.current } }),
      applyNotes: (shift, notes) => {
        // The submit has already written this text: no save may follow it, and an older armed debounce must not undo it.
        const timer = shift === 'DS' ? dsTimer : nsTimer
        if (timer.current) { clearTimeout(timer.current); timer.current = null }
        pendingResume.current[shift] = false
        savedRef.current = { ...savedRef.current, [shift]: notes.trim() }
        if (shift === 'DS') { dsValueRef.current = notes; setDsValue(notes); dsFailed.current = null }
        else { nsValueRef.current = notes; setNsValue(notes); nsFailed.current = null }
      },
      markSubmitted: (persisted) => {
        loadedRef.current = {
          DS: persisted.DS ? dsValueRef.current : loadedRef.current.DS,
          NS: persisted.NS ? nsValueRef.current : loadedRef.current.NS,
        }
      },
      suspend: () => {
        suspendedRef.current = true
        for (const shift of ['DS', 'NS'] as const) {
          const timer = shift === 'DS' ? dsTimer : nsTimer
          if (timer.current) { clearTimeout(timer.current); timer.current = null; pendingResume.current[shift] = true }   // cancelled, NOT dispatched
        }
      },
      resume: () => {
        suspendedRef.current = false
        for (const shift of ['DS', 'NS'] as const) {
          const value = shift === 'DS' ? dsValueRef.current : nsValueRef.current
          const unsaved = pendingResume.current[shift] || value.trim() !== savedRef.current[shift].trim()
          pendingResume.current[shift] = false
          // Save NOW, not after a fresh 4 s debounce: resume() only runs once the submit has resolved or been abandoned, so nothing can
          // get ahead of it, and a note typed just before Submit must not sit unsaved (iOS never blurs on a tap; closing the app loses it).
          if (unsaved) fireSave(shift, value)
        }
      },
    })
    // No deps array: the handle is rebuilt every render, so flush() (which closes over the screen text and, via
    // fireSave/drainShift, the detachmentId/workDate props) is never stale;
    // everything else on it reads refs. Registered on the caller's ref AND in the scope (sibling DARMobileCards).
    useImperativeHandle(ref, makeHandle)
    useImperativeHandle(scope?.handoverRef, makeHandle)

    const statusLabel = (s: { saving: boolean; error: string | null; savedAt: number | null }) => {
      if (s.error) return <span className="text-rose-700">⚠ {s.error}</span>
      if (s.saving) return <span className="text-zinc-400">Saving…</span>
      if (s.savedAt) return <span className="text-emerald-600">Saved {Math.round((Date.now() - s.savedAt) / 1000)}s ago</span>
      return null
    }

    return (
      <section className="border rounded-md bg-white p-3 space-y-2">
        <h3 className="text-sm font-semibold">Handover notes</h3>
        <div className="space-y-3">
          <div>
            <div className="flex items-center justify-between">
              <label className="text-xs uppercase tracking-wide text-zinc-500">Day shift</label>
              <span className="text-[10px]">{statusLabel(dsStatus)}</span>
            </div>
            <textarea
              value={dsValue}
              onChange={(e) => onChange('DS', e.target.value)}
              onBlur={() => onBlur('DS')}
              disabled={locked}
              rows={3}
              placeholder="What does the incoming supervisor need to know?"
              aria-label="Day shift handover notes"
              className={`mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 text-base md:text-sm ${TAP_ALWAYS}`}
            />
          </div>
          <div>
            <div className="flex items-center justify-between">
              <label className="text-xs uppercase tracking-wide text-zinc-500">Night shift</label>
              <span className="text-[10px]">{statusLabel(nsStatus)}</span>
            </div>
            <textarea
              value={nsValue}
              onChange={(e) => onChange('NS', e.target.value)}
              onBlur={() => onBlur('NS')}
              disabled={locked}
              rows={3}
              placeholder="What does the incoming supervisor need to know?"
              aria-label="Night shift handover notes"
              className={`mt-1 w-full rounded border border-zinc-300 px-2 py-1.5 text-base md:text-sm ${TAP_ALWAYS}`}
            />
          </div>
        </div>
      </section>
    )
  },
)
