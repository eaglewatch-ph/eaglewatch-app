// components/reports/ai-grammar/useFilingReview.tsx
'use client'
// The filing-time review step's state machine (PR 3b). One hook per filing form; the host calls
// begin() between "the writer pressed Submit" and "send the save", and follows the outcome contract:
//   busy      -> return at once, touch nothing (the first attempt still owns the host's busy state)
//   cancelled -> release the host's busy state and stop
//   proceed   -> continue the save, adding `grammar` when non-null
// Every rule that keeps the step from blocking a save or paying twice lives here (plan Task 3 "Behaviour").
// Everything this hook does before the writer decides runs over fetch with ONE AbortController and ONE 15 s
// deadline — never a Server Action — so an abort genuinely frees the page (Next runs Server Actions through one queue).
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { isOnline } from '@/lib/offline/use-online-status'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'
import type { FilingContext, FilingSurface } from '@/lib/ai-grammar/filing'
import type { GrammarKind } from '@/lib/ai-grammar/kinds'
import {
  buildGrammar, persistedForm, segmentKey, toReviewItems, toWireSegments, writeGrammarToFormData,
  type FilingGrammar, type FilingHostSegment, type ItemChoice, type ReviewItem,
} from '@/lib/ai-grammar/filing-normalise'
import { cachedFilingKindOff, fetchFilingCheck, fetchFilingKinds } from './filing-fetch'
import FilingReviewStep, { FilingCheckingNotice } from './FilingReviewStep'

export const FILING_STEP_TIMEOUT_MS = 15_000

export type FilingOutcome =
  // `ran`: a check was really available for this attempt (online, the kind is on) — false for offline / Off / a failed or
  // stalled kinds read / disabled / nothing to check. Hosts use it to word notes about what the step did NOT check.
  | { status: 'proceed'; grammar: FilingGrammar | null; ran: boolean }
  | { status: 'cancelled' }
  | { status: 'busy' }

export type FilingReview = {
  begin: (input: { context: FilingContext; segments: FilingHostSegment[] }) => Promise<FilingOutcome>
  /** The inline step (or the "checking" notice); null while idle. Render it where the form's body was. */
  step: ReactNode
  /** True from the moment begin() starts checking until the writer decides: the host hides its form and stays busy. */
  active: boolean
  /** Call after every SUCCESSFUL save on a form that stays mounted: next attempt is a new filing. */
  reset: () => void
  /** Abandon the filing (sheet closed, edit cancelled, unmount): aborts, resolves a pending attempt `cancelled`, forgets memory + token. */
  cancel: () => void
  /** The host already holds this text in its final form because the writer's decision was APPLIED inside a submit that then
   *  failed (so its provenance was never recorded). Never send the text for a new check in this submission, and carry the
   *  writer's decision for it forward so the retry's grammar re-sends it under the same token. Forgotten by reset()/cancel().
   *  `text` is normalised to the persisted form; with no matching decision it is simply remembered as clean. */
  markApplied: (seg: { field: string; rowKey?: string; text: string }) => void
}

type Memo =
  | { state: 'clean' | 'uncertain'; text: string }
  | { state: 'shown'; text: string; item: ReviewItem }
  | { state: 'decided'; text: string; item: ReviewItem; choice: ItemChoice }
type StepResult = { kind: 'finish'; choices: Record<string, ItemChoice> } | { kind: 'skip' } | { kind: 'back' } | { kind: 'cancel' }

const PROCEED_NONE: FilingOutcome = { status: 'proceed', grammar: null, ran: false }
const PROCEED_RAN_NONE: FilingOutcome = { status: 'proceed', grammar: null, ran: true }

/** Exported for its test only. */
export function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Nobody will ever read p's outcome here: a later rejection of p must not surface as an unhandled rejection.
    if (signal.aborted) { p.catch(() => {}); reject(new Error('aborted')); return }
    const onAbort = () => reject(new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

export function useFilingReview({ kind, surface, enabled = true }: { kind: GrammarKind; surface: FilingSurface; enabled?: boolean }): FilingReview {
  const [phase, setPhase] = useState<'idle' | 'checking' | 'review'>('idle')
  const [items, setItems] = useState<ReviewItem[]>([])
  const tokenRef = useRef<string | null>(null)
  // R2: keyed by segment key AND exact text — every attempted version is kept until reset()/cancel().
  const memoRef = useRef<Map<string, Map<string, Memo>>>(new Map())
  const inflightRef = useRef<Promise<FilingOutcome> | null>(null)
  const genRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const settleRef = useRef<((r: StepResult) => void) | null>(null)
  const mountedRef = useRef(false)

  const setPhaseSafe = useCallback((p: 'idle' | 'checking' | 'review') => { if (mountedRef.current) setPhase(p) }, [])

  // Warm the shared kinds cache while the writer fills the form. The result is NOT held: every attempt asks the
  // helper again (a cached Off proceeds at once; a stale On is re-read), so a switch change or a recovered read is honoured.
  useEffect(() => { if (enabled) void fetchFilingKinds() }, [enabled])

  const forget = useCallback(() => { tokenRef.current = null; memoRef.current = new Map() }, [])

  const cancel = useCallback(() => {
    genRef.current += 1
    abortRef.current?.abort()
    const settle = settleRef.current
    settleRef.current = null
    settle?.({ kind: 'cancel' })
    forget()
    setPhaseSafe('idle')
  }, [forget, setPhaseSafe])

  // Strict-mode safe: mark mounted in the effect body, cancel on cleanup.
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; cancel() }
  }, [cancel])

  const reset = useCallback(() => { forget() }, [forget])

  const markApplied = useCallback((seg: { field: string; rowKey?: string; text: string }) => {
    const text = persistedForm(seg.field, seg.text)
    if (text === null) return
    const key = segmentKey(seg.field, seg.rowKey)
    let per = memoRef.current.get(key)
    if (!per) { per = new Map(); memoRef.current.set(key, per) }
    // The decision whose final text IS this text (a "Use" / edited suggestion that was written): same item, same choice, so the
    // retry's grammar has the same decision and the same change.
    const decided = [...per.values()].find((m): m is Extract<Memo, { state: 'decided' }> =>
      m.state === 'decided' && buildGrammar('', [m.item], { [m.item.checkId]: m.choice }).changes[0]?.final === text)
    per.set(text, decided ? { state: 'decided', text, item: decided.item, choice: decided.choice } : { state: 'clean', text })
  }, [])

  const begin = useCallback((input: { context: FilingContext; segments: FilingHostSegment[] }): Promise<FilingOutcome> => {
    if (inflightRef.current) return Promise.resolve<FilingOutcome>({ status: 'busy' })
    const { context, segments } = input
    if (!enabled || segments.length === 0) return Promise.resolve(PROCEED_NONE)

    const gen = ++genRef.current
    const controller = new AbortController()
    abortRef.current = controller
    const current = () => genRef.current === gen
    const cancelled: FilingOutcome = { status: 'cancelled' }
    const memoFor = (s: FilingHostSegment): Memo | undefined => memoRef.current.get(segmentKey(s.field, s.rowKey))?.get(s.text)
    const remember = (s: FilingHostSegment, m: Memo) => {
      const key = segmentKey(s.field, s.rowKey)
      let per = memoRef.current.get(key)
      if (!per) { per = new Map(); memoRef.current.set(key, per) }
      per.set(s.text, m)
    }
    // Everything the writer already decided for text that is still in this submission.
    const outcomeFromMemory = (): FilingOutcome => {
      const decided: ReviewItem[] = []
      const choices: Record<string, ItemChoice> = {}
      for (const s of segments) {
        const m = memoFor(s)
        if (m?.state === 'decided') { decided.push(m.item); choices[m.item.checkId] = m.choice }
      }
      return { status: 'proceed', grammar: decided.length > 0 ? buildGrammar(tokenRef.current ?? '', decided, choices) : null, ran: true }
    }

    const run = async (): Promise<FilingOutcome> => {
      // R4: availability and auto-skip rules run on EVERY attempt, BEFORE any remembered suggestion is reused.
      if (!isOnline()) return PROCEED_NONE
      if (cachedFilingKindOff(kind)) return PROCEED_NONE   // Off (any age): no wait, no request; a stale answer refreshes in the background
      const timer = setTimeout(() => controller.abort(), FILING_STEP_TIMEOUT_MS)   // ONE deadline: kinds read + check
      const fresh = segments.filter((s) => !memoFor(s))
      let kindsPassed = false                                // the kind is on: a check was available for this attempt
      let sent = false                                       // a segment is "uncertain" only if its request actually went out
      let toShow: ReviewItem[] = []
      try {
        const allowed = await raceAbort(fetchFilingKinds(), controller.signal)
        if (!current()) return cancelled
        if (!allowed.has(kind)) { setPhaseSafe('idle'); return PROCEED_NONE }              // Off: no request, no token, nothing remembered
        kindsPassed = true
        const reshown = segments.flatMap((s) => { const m = memoFor(s); return m?.state === 'shown' ? [m.item] : [] })
        toShow = reshown
        if (fresh.length > 0) {
          // Only now — the kind is on and a check really goes out — does the host's form give way to the "checking" notice.
          // While the kinds read is pending (or when it says Off) the writer sees nothing at all.
          setPhaseSafe('checking')
          tokenRef.current ??= crypto.randomUUID()
          sent = true
          // Raced against the signal too, so an abort frees the host even if a fetch ignored it.
          const res = await raceAbort(
            fetchFilingCheck(
              { kind, surface, filingToken: tokenRef.current, context, segments: toWireSegments(fresh) },
              controller.signal,
            ),
            controller.signal,
          )
          if (!current()) return cancelled
          if (res.status !== 'ready') {
            for (const s of fresh) remember(s, { state: 'uncertain', text: s.text })
            setPhaseSafe('idle'); return PROCEED_RAN_NONE      // auto-skip: no grammar fields (the memory above is kept for a later eligible retry)
          }
          const got = toReviewItems(res.items, fresh)
          for (const s of fresh) {
            const it = got.find((i) => i.key === segmentKey(s.field, s.rowKey))
            remember(s, it ? { state: 'shown', text: s.text, item: it } : { state: 'clean', text: s.text })
          }
          const wanted = new Set([...reshown, ...got].map((i) => i.key))
          toShow = segments.flatMap((s) => {
            const m = memoFor(s)
            return m?.state === 'shown' && wanted.has(m.item.key) ? [m.item] : []
          })
        }
      } catch {
        if (!current()) return cancelled
        if (sent) for (const s of fresh) remember(s, { state: 'uncertain', text: s.text })   // we SENT this text and got no usable answer: never re-send it automatically
        setPhaseSafe('idle')
        return kindsPassed ? PROCEED_RAN_NONE : PROCEED_NONE   // auto-skip: no grammar fields, memory kept
      } finally {
        clearTimeout(timer)
      }

      if (toShow.length === 0) { setPhaseSafe('idle'); return outcomeFromMemory() }
      setItems(toShow)
      setPhaseSafe('review')
      return new Promise<FilingOutcome>((resolve) => {
        settleRef.current = (r) => {
          settleRef.current = null
          setPhaseSafe('idle')
          if (r.kind === 'back' || r.kind === 'cancel') { resolve(cancelled); return }
          // This runs inside a click handler: a throw here would never reach run()'s catch and would leave the host busy
          // for good, so it files with no grammar fields instead (the step never blocks a save).
          try {
            const choices = r.kind === 'finish' ? r.choices : {}
            for (const item of toShow) {
              const seg = segments.find((s) => segmentKey(s.field, s.rowKey) === item.key)!
              remember(seg, { state: 'decided', text: item.original, item, choice: choices[item.checkId] ?? { choice: 'keep' } })
            }
            resolve(outcomeFromMemory())
          } catch {
            resolve(PROCEED_NONE)
          }
        }
      })
    }

    // ANY throw in the attempt (outside run()'s own try, e.g. the online probe) still resolves: the host awaits this
    // outside its own try/finally, so a rejection would leave it busy for good. It files with no grammar fields.
    const safe = run().catch((err: unknown): FilingOutcome => {
      // Fail-open, but never silent: an unexpected throw here is a bug (run() catches its own expected failures).
      void captureExceptionLazy(err, { level: 'warning', tags: { ai_grammar_filing: 'begin', kind, surface } })
      if (current()) setPhaseSafe('idle')
      return current() ? PROCEED_NONE : cancelled
    })
    const p: Promise<FilingOutcome> = safe.finally(() => { if (inflightRef.current === p) inflightRef.current = null })
    inflightRef.current = p
    return p
  }, [kind, surface, enabled, setPhaseSafe])

  const finish = useCallback((choices: Record<string, ItemChoice>) => { settleRef.current?.({ kind: 'finish', choices }) }, [])
  const skipAllItems = useCallback(() => { settleRef.current?.({ kind: 'skip' }) }, [])
  const back = useCallback(() => { settleRef.current?.({ kind: 'back' }) }, [])

  const step: ReactNode =
    phase === 'idle' ? null
      : phase === 'checking' ? <FilingCheckingNotice onSkip={() => abortRef.current?.abort()} />
        : <FilingReviewStep items={items} onFinish={finish} onSkip={skipAllItems} onBack={back} />

  return { begin, step, active: phase !== 'idle', reset, cancel, markApplied }
}

/** FormData hosts: begin + write the decided grammar into `fd`. Returns the outcome status. `segments` is a THUNK, so a
 *  throw while building them (read from `fd`) happens in here, not in the host's argument list. ANY throw resolves
 *  'proceed' with no grammar fields on `fd`: the step never blocks a save or leaves a host busy. */
export async function fileWithReview(
  filing: FilingReview,
  args: { fd: FormData; context: FilingContext; segments: () => FilingHostSegment[] },
): Promise<FilingOutcome['status']> {
  try {
    const out = await filing.begin({ context: args.context, segments: args.segments() })
    if (out.status === 'proceed' && out.grammar) writeGrammarToFormData(args.fd, out.grammar)
    return out.status
  } catch (err) {
    void captureExceptionLazy(err, { level: 'warning', tags: { ai_grammar_filing: 'file_with_review' } })
    try { args.fd.delete('__grammar_token'); args.fd.delete('__grammar_decisions') } catch { /* nothing left to undo */ }
    return 'proceed'
  }
}
