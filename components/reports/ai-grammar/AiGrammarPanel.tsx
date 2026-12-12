// components/reports/ai-grammar/AiGrammarPanel.tsx
'use client'
// The reviewer's AI grammar panel (spec §5.3, §16, §17.4.4). The server decides
// visibility (switch, pilot, gate, eligibility); this renders what it returns.
//
// Cost guard (Codex 3a plan review finding 2): the review request may reserve
// budget and make a PAID model call. Requests go through the page's review
// cache (ReportTextProvider — above the view/edit boundary, so the instance
// that mounts after Edit → Cancel reuses it), keyed by (kind, report, rev,
// eligibilityKey): StrictMode's double effect, re-renders and remounts share
// ONE request per key. Other tabs and reloads are covered on the server
// (ai_grammar_reserve_review → a `checking` view, polled here). Responses for
// a key the panel has left, or older than its latest load, are ignored
// (`loadGen` / `fixGen`, one owner each).
// Ordering of replies (ReportTextProvider.publishView): a READ (load / poll /
// re-check) is stamped when it STARTS — it may have read before a concurrent
// mutation committed; a mutation reply is stamped when it ARRIVES — it is a
// post-commit snapshot, so it outranks every read that started before it and
// loses to every read that starts after it.
// Terminal server denials (hidden / ineligible / not_configured) are NOT ordered
// like that: they set the page's REPORT-LEVEL DENIAL LATCH (publishView; Codex
// recheck 2, D1/D2). A denial is never refused by ordering, outlives the narrative
// rev it was seen on, and outranks every mutation reply (a mutation never clears
// it). While it is set the nudge count is 0, no published view is adopted, and
// nothing re-checks or polls; only a `ready` READ that started after it was set
// clears it. A new key (rev / status) therefore asks the server ONCE, fresh,
// instead of trusting anything cached before the denial.
// What a latched panel shows: nothing — except (1) not_configured, which is shown
// to everyone who reaches it (the server only says it after the switch + pilot check
// admitted the viewer, so a missing key is never silent), and (2) a viewer who HAD
// access (cache.hadAccess: a ready view was accepted on this page) and a hidden
// denial, who gets a one-line "not available right now" + Check again (a forced read
// of the active key; a ready reply clears the latch through publishView). That is the way back from a switch flipped Pilot → Off → Pilot or a
// key removed and restored, short of a rev / status change or a reload. A viewer who
// never had access sees nothing for hidden, and nobody sees anything for ineligible.
// A signed-out reply (`error` + `signedOut`) is an error, never a denial: it is not
// latched, and it is shown (message + Try again) only when hadAccess — otherwise a
// non-reviewer would see an AI panel appear because their session expired.
// Every ready view — from a load, an apply, a reject, or a conflict — is pushed
// into the page's ReportTextProvider, so the panel, the view-mode fields and
// the edit form always show the same rev/text.
// Progress (PR A): every LOCAL check the panel runs shows an indeterminate bar + an elapsed counter
// (progress.tsx; no clock read here — the counter only counts a shared 1 s ticker). Each local activity
// has a TOKEN that changes per request (load / recheck / fixing / paused / denied); the one active token
// (`checkToken`) feeds useElapsedSeconds, so a newer request restarts the count and a late reply from a
// superseded one never stops the newer one's bar (each activity is cleared by its OWN generation only).
// The counter and the "taking longer" line are NEVER inside a live region; one persistent sr-only
// announcer says "slow" once and "finished / couldn't check" once. The server-side `checking` poll
// shows a bar only (no counter: it can run ~100 s by design).
// Never "clean" while anything is unchecked (finding 3): apply/reject/conflict
// responses never call the model, so a view with uncheckedFields > 0 and no
// paused / keyless / checking reason gets ONE real check for its key — or, if
// that key was already checked, inherits that check's reason.
// Eligibility (finding 4): the CI's status is part of the key, so resolving a
// CI shows the panel and emailing / reopening it hides stale suggestions
// without a reload.
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  applyGrammar, rejectGrammar, type ApplyInput,
} from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import { fetchGrammarReview } from './grammar-fetch'
import type { GrammarReviewView, SuggestionItem } from '@/lib/ai-grammar/review'
import type { NarrativeField, ReportKind } from '@/lib/reports/narrative-fields'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDate } from '@/components/datetime/PhtDate'
import { lfNewlines } from '@/lib/ai-grammar/newlines'
import SuggestionCard from './SuggestionCard'
import { AiCheckingBar, ElapsedSeconds, SLOW_AFTER_SECONDS, useElapsedSeconds } from './progress'
import { isDenial, newReviewCache, notifyReviews, type PublishedView, nextStamp, publishView, subscribeReviews, useReportText } from './ReportTextProvider'
import { actionFailureText } from '@/lib/ui/failure-text'

type View = GrammarReviewView | { status: 'loading' }
const btn = cn('rounded-md border px-3 py-1.5 text-sm disabled:opacity-50', TAP_ALWAYS)
// While another request for this report + text is running (`checking`): re-ask
// every 10 s, at most 10 times (≈ 100 s > the 90 s server in-flight window).
// 6 requests/min stays inside the 30/min ai_grammar_review rate limit.
export const CHECKING_POLL_MS = 10_000
export const CHECKING_MAX_POLLS = 10
const SLOW_TEXT = 'Taking longer than usual — still working'
const CHECK_FINISHED = 'Grammar review finished.'
// Worded differently from the visible lines ("Couldn't check grammar right now.", the "AI grammar check" title) so the page never carries the same text twice.
const CHECK_FAILED = 'Grammar review failed.'
// The server-side `checking` poll ran out: worded unlike the visible "Still being checked elsewhere" / "Another check of this report is still running" lines.
const POLL_GAVE_UP = "The other check hasn't finished yet."
/** How a LOCAL check that just settled sounds. A ready reply that is still `checking` (the server's poll continues) and a denial say nothing here. */
const outcomeMsg = (v: GrammarReviewView) => v.status === 'error' ? CHECK_FAILED : v.status === 'ready' && !v.checking ? CHECK_FINISHED : ''

export default function AiGrammarPanel({ kind, reportId, eligibilityKey = '', compact = false }: {
  kind: ReportKind
  reportId: string
  /** The report's review-eligibility state (CI: its status). A change re-asks the server. */
  eligibilityKey?: string
  /** Forwarded to every card: single-column plain before / after for narrow hosts (the queue sheet). */
  compact?: boolean
}) {
  const text = useReportText()
  const [localCache] = useState(newReviewCache)   // no provider (3c sheet): this instance only
  const cache = text?.reviewCache ?? localCache
  const hasText = text !== null
  const textRev = text?.rev
  const applyServerUpdate = text?.applyServerUpdate
  const setPendingCountRaw = text?.setPendingCount
  const setPendingFieldsRaw = text?.setPendingFields
  // Count and field list always move together (U4: the nudge names the fields). Both come from a view already in hand — no request.
  const setPendingCount = useCallback((n: number, fields: readonly NarrativeField[] = []) => {
    setPendingCountRaw?.(n)
    setPendingFieldsRaw?.(n > 0 ? [...fields] : [])
  }, [setPendingCountRaw, setPendingFieldsRaw])
  // The displayed view AND the key it belongs to (`origin`, eligibility
  // included) — Codex 3rd pass finding 3: the unchecked-fields re-check must
  // only ever act on a view that belongs to the ACTIVE key.
  // `seq` is the stamp of the request that produced the shown view (0: none) — a
  // published view is only ever adopted over an OLDER one (3a Codex C3).
  const [shown, setShown] = useState<{ origin: string | null; view: View; seq: number }>({ origin: null, view: { status: 'loading' }, seq: 0 })
  // The page's denial latch, mirrored into state: while it is set it IS the view (every
  // effect below then sees a non-ready view and stays dormant — no re-check, no poll).
  const [denial, setDenial] = useState(() => cache.denial)
  const view: View = denial ? denial.view : shown.view
  const [busy, setBusy] = useState(false)
  /** Check again on a latched panel: where the last attempt stands, for the key it was made on (a key change reads as idle). */
  const [deniedTry, setDeniedTry] = useState<{ key: string; phase: 'checking' | 'still' | 'failed' | 'idle'; id: number }>({ key: '', phase: 'idle', id: 0 })
  /** Identity of the newest Check again attempt: only it may settle `deniedTry`. */
  const deniedTryId = useRef(0)
  /** Check again on a PAUSED panel (U10), same idea as deniedTry: 'checking' while the forced re-check runs, 'still' when it came back
   *  paused again. Any other outcome (normal view, error) ends idle — the view itself then says what happened. */
  const [pausedTry, setPausedTry] = useState<{ key: string; phase: 'checking' | 'still' | 'idle'; id: number }>({ key: '', phase: 'idle', id: 0 })
  const pausedTryId = useRef(0)
  const [lostOp, setLostOp] = useState<{ op: ApplyInput; labels: string[] } | null>(null)
  const [done, setDone] = useState<string[]>([])
  const [pollGaveUp, setPollGaveUp] = useState(false)
  /** The closing announcement of the newest LOCAL check, set only by that check's own settle handlers (never derived while rendering),
   *  bound to the key the outcome BELONGS to: it is spoken only while that key is the active one. */
  const [endMsg, setEndMsg] = useState<{ key: string; msg: string }>({ key: '', msg: '' })
  /** The loadGen of the load that set the current loading view (progress token `load:<n>`; a remount joining a cached request gets its own). */
  const [loadTok, setLoadTok] = useState<number | null>(null)
  /** A forced "Check again" on a READY view that keeps the list on screen: which key, and the loadGen of that request. */
  const [rechecking, setRechecking] = useState<{ key: string; gen: number } | null>(null)
  /** The automatic re-check after an apply / conflict (unchecked fields): which key, and the fixGen of that re-check. */
  const [fixing, setFixing] = useState<{ key: string; gen: number } | null>(null)
  const activeKey = useRef<string | null>(null)
  const mounted = useRef(false)
  /** The key whose checking poll gave up — its `checking` is never inherited again (Check again is the way back). */
  const gaveUpKey = useRef<string | null>(null)
  /** A forced re-check of the same key is loading: keep the last known pending count. */
  const holdCount = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  // Two generations, one owner each: `loadGen` belongs to the loader and is
  // bumped on EVERY active-key transition, cache hits included (Codex recheck
  // finding 2); `fixGen` belongs to the unchecked-fields re-check. A transition
  // bumps BOTH — the loader supersedes a pending re-check; a re-check NEVER
  // supersedes the loader (05d0b8ec2 shared one counter, so a re-check started
  // on the same render as a status-change load voided that load and left
  // "Checking grammar…" forever).
  const loadGen = useRef(0)
  const fixGen = useRef(0)
  const inFlight = useRef(false)
  const pausedAsking = useRef<string | null>(null)   // the key whose paused re-check is in flight (guards a same-tick double press)

  const keyFor = useCallback(
    (rev: number | undefined) => `${kind}:${reportId}:${hasText ? String(rev) : 'local'}:${eligibilityKey}`,
    [kind, reportId, hasText, eligibilityKey],
  )
  const key = keyFor(textRev)

  /** Show a view with the key it belongs to. A ready view belongs to ITS rev's
   *  key — where it is published (so a remount, and the key change its own rev
   *  push causes, need no request) — and what is shown is whatever STANDS there:
   *  a late reply older than an already published one shows the newer view
   *  instead (`seq` = the stamp of the reply; `mut` marks a mutation reply). A
   *  terminal DENIAL (hidden / ineligible / not_configured) sets the report-level
   *  denial latch instead (publishView; 3a Codex recheck 2) and a ready read that
   *  started before the latch is refused. `error` is transient: shown, never published.
   *  Returns whether `v` itself stands (and the entry that does): the checking poll
   *  must not end on a reply that was refused (3a fix 2 review I1). */
  const adopt = useCallback((v: GrammarReviewView, origin: string, seq: number, mut?: number): { accepted: boolean; entry: PublishedView | undefined } => {
    if (v.status !== 'ready' && !isDenial(v)) { setShown({ origin, view: v, seq }); return { accepted: true, entry: undefined } }
    const own = v.status === 'ready' ? keyFor(v.rev) : origin
    const res = publishView(cache, own, seq, v, mut)
    if (res.entry) setShown({ origin: own, view: res.entry.view, seq: res.entry.seq })
    // A denial reply on a page with nobody mounted: keep the nudge count truthful (a mounted panel owns it).
    if (isDenial(v) && cache.listeners.size === 0) setPendingCount(0)
    return res
  }, [cache, keyFor, setPendingCount])

  /** The closing message of a settled check, bound to the key its outcome belongs to: a ready reply to ITS rev's key (where adopt
   *  published it, which may be newer than the key that asked), anything else to the asking key. */
  const outcomeFor = useCallback((v: GrammarReviewView, asked: string) => ({ key: v.status === 'ready' ? keyFor(v.rev) : asked, msg: outcomeMsg(v) }), [keyFor])

  /** A READ reply for a key the page has already LEFT (an apply moved it to a new rev, the status
   *  changed): it is dropped — except `hidden` / `not_configured`, which are about the REPORT
   *  (switch Off, access lost, no key), not about that key, so they still set the denial latch
   *  (3a fix 3 review I1: ruling "any read denial sets the latch"). `ineligible` is status-specific
   *  and stays ignored for a key the page left. The latch is set on the key now ACTIVE, and only
   *  the latch — nothing else about the shown state is touched. */
  const latchLeft = useCallback((v: GrammarReviewView, k: string, seq: number) => {
    if (v.status !== 'hidden' && v.status !== 'not_configured') return
    publishView(cache, activeKey.current ?? k, seq, v)
    if (cache.listeners.size === 0) setPendingCount(0)
  }, [cache, setPendingCount])

  /** A mutation reply (apply / reject / conflict) lands. It carries the page's
   *  newest text, so it reaches the provider EVEN IF this panel has unmounted
   *  meanwhile (Edit clicked mid-request) — the provider outlives the panel and
   *  the edit form reads it. The panel itself only shows it while the key it was
   *  sent from is still the active one: a reply for a state the page has left
   *  (status changed, another rev loaded) must not bring stale suggestions back. */
  const land = useCallback((v: GrammarReviewView, origin: string, seq: number, mut: number) => {
    let stands = true
    if (isDenial(v)) {
      // Sets the latch (never refused by ordering); the mounted panel sees it through its subscription.
      publishView(cache, origin, seq, v, mut)
      if (cache.listeners.size === 0) setPendingCount(0)
      return
    } else if (v.status === 'ready') {
      // Publish FIRST: every panel that is mounted on this key — this one, or the
      // instance an Edit → Cancel remount created while the request was in
      // flight — adopts it through its subscription (3a Codex C3). A reply older
      // than one already published never overwrites it. While the denial
      // latch is set this still publishes (the data is there once a later read clears
      // the latch) and still pushes the committed text into the page, but it NEVER
      // clears the latch (3a Codex recheck 2, D1).
      stands = publishView(cache, keyFor(v.rev), seq, v, mut).accepted
      applyServerUpdate?.(v.current, v.rev)
    }
    if (mounted.current && activeKey.current === origin) adopt(v, origin, seq, mut)
    // Nobody on screen (Edit mode): keep the page's nudge count truthful. If ANOTHER
    // panel is mounted it owns the count (it adopts this view when its key matches,
    // and ignores it when the page has left the key) — never clobber it from here.
    else if (!mounted.current && stands && cache.listeners.size === 0) {
      if (v.status === 'ready') setPendingCount(cache.denial ? 0 : v.items.length, v.items.map((i) => i.field))
    }
  }, [cache, keyFor, adopt, applyServerUpdate, setPendingCount])

  // Views published by ANY instance for the key on screen (a mutation reply that
  // lands after Edit → Cancel remounted this panel; a re-check from elsewhere):
  // adopt it unless what is shown is as new or newer. Only the ACTIVE key — a
  // reply for a state the page has left never comes back.
  useEffect(() => subscribeReviews(cache, () => {
    setDenial(cache.denial)                       // the latch was set / refreshed / cleared (by any instance)
    const k = activeKey.current
    const pub = k ? cache.published.get(k) : undefined
    if (!k || !pub || !mounted.current) return
    setShown((cur) => (cur.origin === k && cur.seq >= pub.seq ? cur : { origin: k, view: pub.view, seq: pub.seq }))
  }), [cache])
  // A change between this render and the subscription above is not missed.
  useEffect(() => { setDenial(cache.denial) }, [cache])

  /** One review request per key (a route-handler fetch, never a Server Action — see grammar-fetch.ts); `force` (Try again / Check again / poll) bypasses the cache. */
  const request = useCallback((k: string, force: boolean, after?: number): Promise<GrammarReviewView> => {
    const cached = force ? undefined : cache.reviews.get(k)
    // `after` (the denial latch's stamp): a cached request that STARTED before the denial may have
    // read before it and could restore nothing, so it is not reused — ask the server fresh.
    if (cached && (after === undefined || (cache.stamps.get(cached) ?? 0) > after)) return cached
    const fresh = fetchGrammarReview(kind, reportId)
    cache.stamps.set(fresh, nextStamp(cache))      // a READ is stamped when it STARTS (it may read pre-commit state)
    cache.reviews.set(k, fresh)
    const mark = () => { cache.settled.add(fresh) }
    fresh.then(mark, mark)   // two-arg then, never .finally: that would leave an unhandled rejection
    // A rejected call (network error, non-2xx, an unparseable or redirected
    // reply) is not a result: forget it so a later mount can ask again.
    fresh.catch(() => { if (cache.reviews.get(k) === fresh) cache.reviews.delete(k) })
    return fresh
  }, [cache, kind, reportId])

  /** The stamp a (possibly shared) review request was started with. */
  const stampOf = useCallback((p: Promise<GrammarReviewView>) => cache.stamps.get(p) ?? 0, [cache])

  const load = useCallback((k: string, force = false, keepShown = false): Promise<GrammarReviewView> | undefined => {
    if (!force && activeKey.current === k) return
    activeKey.current = k
    // EVERY active-key transition — a cache hit included — voids every older
    // reply (Codex recheck finding 2) and any pending re-check (3rd pass #3).
    const mine = ++loadGen.current
    fixGen.current += 1
    setFixing(null)         // a newer load supersedes every older re-check, so its progress ends too
    setRechecking(null)
    setPollGaveUp(false)
    setEndMsg((e) => (e.key === k ? e : { key: '', msg: '' }))   // a message bound to another key is dropped (render never shows it anyway); the target key's own is kept
    gaveUpKey.current = null
    holdCount.current = force
    // Under the report's denial latch (Codex recheck 2): the same key as the denial → show it and
    // ask nothing; any OTHER key (a new rev / status) never adopts a published ready entry — it
    // asks the server ONCE, fresh, and only a ready read that starts now can restore anything.
    const latched = force ? null : cache.denial
    if (latched && latched.key === k) { setShown({ origin: k, view: latched.view, seq: latched.seq }); return }
    const latest = force || latched ? undefined : cache.published.get(k)
    if (latest) { setShown({ origin: k, view: latest.view, seq: latest.seq }); return }
    // keepShown (the plain Check again on a ready view): the list stays on screen; the header shows the progress instead.
    if (keepShown) setRechecking({ key: k, gen: mine })
    else { setShown({ origin: k, view: { status: 'loading' }, seq: 0 }); setLoadTok(mine) }
    const current = () => mine === loadGen.current && activeKey.current === k
    setEndMsg({ key: k, msg: '' })   // a new local check really starts here
    const asked = request(k, force, latched?.seq)
    asked
      .then((v) => { if (current()) { adopt(v, k, stampOf(asked)); setEndMsg(outcomeFor(v, k)) } else latchLeft(v, k, stampOf(asked)) })
      .catch((e) => { if (current()) { setShown({ origin: k, view: { status: 'error', message: actionFailureText(e, "Couldn't check grammar right now.") }, seq: stampOf(asked) }); setEndMsg({ key: k, msg: actionFailureText(e, CHECK_FAILED) }) } })
    if (keepShown) {
      const end = () => setRechecking((r) => (r && r.gen === mine ? null : r))   // only THIS request ends its own progress
      asked.then(end, end)   // two-arg then, never .finally: that would leave an unhandled rejection
    }
    return asked   // Check again on a latched panel reads the outcome from it
  }, [cache, request, adopt, stampOf, latchLeft, outcomeFor])

  // Mount, a new rev (an outside save, another tab, an apply), a new
  // eligibility state: one load per key — a repeat is a no-op.
  useEffect(() => { load(key) }, [load, key])

  // Push every ready view into the page (no-op unless its rev is newer).
  useEffect(() => {
    if (view.status === 'ready') applyServerUpdate?.(view.current, view.rev)
  }, [view, applyServerUpdate])

  const pendingCount = view.status === 'ready' ? view.items.length : 0
  // The field list is keyed too (U4): an apply plus a re-check can swap which fields are pending while the COUNT stays the same.
  const pendingFieldsKey = view.status === 'ready' ? view.items.map((i) => i.field).join(',') : ''
  const loadingStatus = view.status === 'loading'
  useEffect(() => {
    // A forced re-check (Check again) of the same key keeps the last known count
    // instead of flashing 0 into the page's nudge.
    if (loadingStatus && holdCount.current) return
    setPendingCount(pendingCount, pendingFieldsKey === '' ? [] : (pendingFieldsKey.split(',') as NarrativeField[]))
  }, [pendingCount, pendingFieldsKey, loadingStatus, setPendingCount])

  /** Progress for the automatic re-check: on until the request `p` it waits on settles (whatever the adopt decided); only this generation clears it. */
  const beginFix = useCallback((k: string, gen: number, p: Promise<GrammarReviewView>) => {
    setFixing({ key: k, gen })
    setEndMsg({ key: k, msg: '' })
    const end = () => setFixing((f) => (f && f.gen === gen ? null : f))
    p.then(end, end)
  }, [])

  // Unchecked fields with no stated reason (an apply / reject / conflict
  // response): make sure this key has had ONE real check, or inherit that
  // check's reason. Acts only on a view whose ORIGIN is the active key (status
  // included) — a view left over from before a status change is never acted on
  // — and never makes a second request for a key: if the key already has a
  // request (finished or still in flight), it JOINS that promise and only
  // inherits its paused / keyless / checking reason.
  useEffect(() => {
    if (view.status !== 'ready' || view.uncheckedFields === 0 || view.paused || view.notConfigured || view.checking) return
    if (shown.origin !== key || activeKey.current !== key) return
    const k = key
    const rev = view.rev
    const mine = ++fixGen.current
    const current = () => mine === fixGen.current && activeKey.current === k
    const prior = cache.reviews.get(k)
    if (prior) {
      // A poll that gave up for this key must not be restarted by inheriting its `checking`.
      const gaveUp = gaveUpKey.current === k
      const inFlightPrior = !cache.settled.has(prior)
      if (inFlightPrior) beginFix(k, mine, prior)   // an already-settled prior has nothing in flight: no bar, no announcement
      prior
        .then((v) => {
          if (!current()) { latchLeft(v, k, stampOf(prior)); return }
          if (inFlightPrior) setEndMsg(outcomeFor(v, k))
          if (v.status !== 'ready' || !(v.paused || v.notConfigured || (v.checking && !gaveUp))) return
          setShown((cur) => (cur.origin === k && cur.view.status === 'ready' && cur.view.rev === rev
            ? { origin: k, seq: cur.seq, view: { ...cur.view, paused: v.paused, pausedUntil: v.pausedUntil, notConfigured: v.notConfigured, checking: gaveUp ? undefined : v.checking } }
            : cur))
        })
        .catch((e) => { if (inFlightPrior && current()) setEndMsg({ key: k, msg: actionFailureText(e, CHECK_FAILED) }) })   // the "not checked yet" line + Check again stay
      return
    }
    const asked = request(k, false)
    beginFix(k, mine, asked)
    asked
      .then((v) => { if (current()) { adopt(v, k, stampOf(asked)); setEndMsg(outcomeFor(v, k)) } else latchLeft(v, k, stampOf(asked)) })
      .catch((e) => { if (current()) setEndMsg({ key: k, msg: actionFailureText(e, CHECK_FAILED) }) })   // the "not checked yet" line + Check again stay
  }, [view, shown.origin, key, cache, request, adopt, stampOf, latchLeft, beginFix, outcomeFor])

  // Another tab / device is checking this exact text (server in-flight guard):
  // re-ask on a bounded schedule until its result lands.
  // Every attempt counts toward CHECKING_MAX_POLLS — a REJECTED one too
  // (Codex recheck finding 4: startBackoffPoll swallows a rejection and keeps
  // scheduling with no attempt limit). A rejection is re-thrown below the limit
  // so the loop still backs off; at the limit the poll stops and offers
  // "Check again". The poll owns no generation: it adopts only while its key
  // is still the active one.
  const checkingKey = view.status === 'ready' && view.checking && shown.origin === key ? key : null
  useEffect(() => {
    if (!checkingKey) return
    let polls = 0
    let ended = false
    const giveUp = () => {
      ended = true; stop(); gaveUpKey.current = checkingKey; setPollGaveUp(true)
      if (activeKey.current === checkingKey) setEndMsg({ key: checkingKey, msg: POLL_GAVE_UP })   // the bar goes; say why nothing arrived
    }
    const stop = startBackoffPoll({
      baseMs: CHECKING_POLL_MS,
      run: async () => {
        if (ended) return
        polls += 1
        let v: GrammarReviewView
        const asked = request(checkingKey, true)
        try {
          v = await asked
        } catch (e) {
          if (ended) return
          if (polls >= CHECKING_MAX_POLLS) { giveUp(); return }
          throw e   // below the limit: let startBackoffPoll back off
        }
        if (ended) { latchLeft(v, checkingKey, stampOf(asked)); return }   // a left key's report-level denial still latches
        if (v.status === 'ready' && v.checking) {
          if (polls >= CHECKING_MAX_POLLS) giveUp()
          return
        }
        // The poll ends only when its OWN reply stands, or what stands is no longer
        // `checking`. A reply refused as older than a mutation reply that landed
        // meanwhile (the read may have pre-dated that commit) leaves a still-`checking`
        // view on screen: keep polling — the next read starts after that reply and
        // outranks it. It counts toward CHECKING_MAX_POLLS like any checking reply.
        if (activeKey.current === checkingKey) {
          const { accepted, entry } = adopt(v, checkingKey, stampOf(asked))
          const sv = entry?.view
          if (!accepted && sv && sv.status === 'ready' && sv.checking) {
            if (polls >= CHECKING_MAX_POLLS) giveUp()
            return
          }
          // The bar ends here: say how the server-side check turned out (a denial says nothing — its line is on screen).
          setEndMsg({ key: v.status === 'ready' ? keyFor(v.rev) : checkingKey, msg: isDenial(v) ? '' : v.status === 'error' ? CHECK_FAILED : sv && sv.status === 'ready' && !sv.checking ? CHECK_FINISHED : '' })
        } else latchLeft(v, checkingKey, stampOf(asked))
        ended = true
        stop()
      },
    })
    return () => { ended = true; stop() }
  }, [checkingKey, request, adopt, stampOf, latchLeft, keyFor])

  /** Check again on a latched panel: a forced read of the ACTIVE key. It starts after the latch, so a `ready`
   *  reply clears it (publishView) and the normal panel renders; a denial refreshes it; anything else leaves it. */
  function checkDeniedAgain() {
    const k = key
    const id = ++deniedTryId.current
    setDeniedTry({ key: k, phase: 'checking', id })
    // Only the newest attempt settles. If the page left its key meanwhile it still ENDS (idle): a later
    // return to that key must not find it stuck in "Checking…" with the button disabled (Codex review).
    const settle = (phase: 'still' | 'failed' | 'idle') => {
      if (id === deniedTryId.current) setDeniedTry({ key: k, phase: activeKey.current === k ? phase : 'idle', id })
    }
    load(k, true)?.then((v) => settle(isDenial(v) ? 'still' : v.status === 'ready' ? 'idle' : 'failed'), () => settle('failed'))
  }

  /** Check again on a paused panel: one forced read of that key (the route; it reserves budget itself, and a pause sends nothing to the model).
   *  The newest attempt alone settles, and only a still-paused ready reply keeps a trace ("Checked just now"). */
  function checkPausedAgain(k: string) {
    // A second press of the SAME key while its re-check is still out is ignored. The disabled attribute / the loading shell cannot
    // do this alone: two presses delivered in one tick both reach the handler before React re-renders the button away.
    if (pausedAsking.current === k) return
    pausedAsking.current = k
    const id = ++pausedTryId.current
    setPausedTry({ key: k, phase: 'checking', id })
    const release = () => { if (pausedAsking.current === k) pausedAsking.current = null }
    const settle = (phase: 'still' | 'idle') => {
      release()
      if (id === pausedTryId.current) setPausedTry({ key: k, phase: activeKey.current === k ? phase : 'idle', id })
    }
    const asked = load(k, true)
    if (!asked) { settle('idle'); return }
    asked.then((v) => settle(v.status === 'ready' && v.paused ? 'still' : 'idle'), () => settle('idle'))
  }

  function send(op: ApplyInput, labels: string[]) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setLostOp(null)
    const mut = ++cache.mutations             // start order among mutations
    cache.inFlight++                          // the UIR row bridge outlives a closed sheet while this is above 0
    applyGrammar(kind, reportId, op)
      .then((r) => {
        // A mutation reply is a post-commit snapshot: stamped when it ARRIVES, so it outranks every read that started before it.
        if (r.ok) {
          land(r.data.view, key, nextStamp(cache), mut)
          setDone((d) => [...d, ...labels.map((l) => `✓ ${l}`)])
          return
        }
        if (r.ambiguous) { setLostOp({ op, labels }); return }  // unconfirmed — retry with the SAME op id
        toast.error(r.error)
        if (r.view) land(r.view, key, nextStamp(cache), mut)    // conflict: adopt the fresh view
      })
      .catch(() => setLostOp({ op, labels }))                   // response lost — retry with the SAME op id
      .finally(() => { inFlight.current = false; setBusy(false); cache.inFlight--; notifyReviews(cache) })
  }

  function apply(items: { checkId: string; finalText: string; label: string }[]) {
    if (view.status !== 'ready' || items.length === 0) return
    send(
      { opId: crypto.randomUUID(), rev: view.rev, items: items.map(({ checkId, finalText }) => ({ checkId, finalText })) },
      items.map((i) => i.label),
    )
  }

  function reject(checkId: string, label: string) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    const mut = ++cache.mutations
    cache.inFlight++
    rejectGrammar(kind, reportId, checkId)
      .then((r) => {
        // Stamped on ARRIVAL (post-commit snapshot) — see send().
        if (r.ok) { land(r.data.view, key, nextStamp(cache), mut); setDone((d) => [...d, `✕ ${label}`]); return }
        toast.error(r.error)
        if (r.view) land(r.view, key, nextStamp(cache), mut)    // conflict: adopt the fresh view
      })
      .catch((e) => toast.error(actionFailureText(e, "Couldn't reach the server. Try again.")))
      .finally(() => { inFlight.current = false; setBusy(false); cache.inFlight--; notifyReviews(cache) })
  }

  // ---- progress (PR A) ----
  const deniedShown = (view.status === 'hidden' && cache.hadAccess) || view.status === 'not_configured'
  const deniedPhase = deniedTry.key === key ? deniedTry.phase : 'idle'
  const pausedChecking = pausedTry.key === key && pausedTry.phase === 'checking'
  // The ONE check the panel shows progress for (at most one renders; the token changes with every request).
  let checkToken: string | null = null
  // The very first render, before load() has asked for anything (loadTok still unset), is not a check: a cache hit never becomes one.
  if (view.status === 'loading') checkToken = pausedChecking ? `paused:${pausedTry.id}` : loadTok === null ? null : `load:${loadTok}`
  else if (deniedShown && deniedPhase === 'checking') checkToken = `denied:${deniedTry.id}`
  else if (view.status === 'ready' && rechecking?.key === key) checkToken = `recheck:${rechecking.gen}`
  else if (view.status === 'ready' && fixing?.key === key) checkToken = `fixing:${fixing.gen}`
  const secs = useElapsedSeconds(checkToken)
  const slow = checkToken !== null && secs >= SLOW_AFTER_SECONDS
  // One persistent sr-only announcer. While a check runs it says "slow" once; afterwards it says how the newest local check ended
  // (`endMsg`, set by that request's own settle handler, or by the server-side `checking` poll when it ends; a `checking` reply itself, a denial and a cache hit say nothing).
  const announce = checkToken !== null ? (slow ? SLOW_TEXT : '') : isDenial(view) || endMsg.key !== key ? '' : endMsg.msg
  const announcer = <p role="status" aria-live="polite" className="sr-only" data-ai-grammar-announcer>{announce}</p>
  /** Bar + elapsed counter + (when slow) the calm "still working" line. Rendered OUTSIDE every live region. */
  const progress = (label: boolean) => checkToken === null ? null : (
    <div className="space-y-1" data-ai-progress>
      {label && <p className="text-xs text-gray-600">Checking grammar…</p>}
      <AiCheckingBar compact={compact} />
      <ElapsedSeconds seconds={secs} />
      {slow && <p className="text-xs text-gray-600">{SLOW_TEXT}</p>}
    </div>
  )

  const shell = 'rounded-xl border border-violet-200 bg-violet-50/40 p-4 space-y-3'
  // A latched denial: not_configured always shows (admitted reviewer, key missing); hidden only if the viewer had access (a way back).
  if (view.status === 'hidden' || view.status === 'not_configured') {
    if (!cache.hadAccess && view.status === 'hidden') return null
    const phase = deniedPhase
    return (
      <div data-ai-grammar-panel className={shell}>
        {announcer}
        <p className="text-sm text-gray-700" aria-live="polite">
          {phase === 'checking' ? 'Checking…' : view.status === 'hidden' ? "AI grammar check isn't available right now." : "AI checks aren't configured right now."}
        </p>
        {phase === 'checking' && progress(false)}
        {phase === 'still' && <p className="text-xs text-gray-600">Checked just now — still unavailable.</p>}
        {phase === 'failed' && <p className="text-xs text-amber-900">Couldn&apos;t check right now.</p>}
        <button type="button" disabled={busy || phase === 'checking'} onClick={checkDeniedAgain} className={cn('text-sm underline disabled:opacity-50', TAP_ALWAYS)}>Check again</button>
      </div>
    )
  }
  if (view.status === 'ineligible') return null
  if (view.status === 'loading') {
    if (pausedChecking) {
      return <div data-ai-grammar-panel className={shell}>{announcer}<p className="text-sm text-gray-700" aria-live="polite">Checking…</p>{progress(false)}</div>
    }
    return (
      <div data-ai-grammar-panel className={shell}>
        {announcer}
        <div role="status" aria-live="polite"><p className="text-sm text-gray-600">Checking grammar…</p></div>
        {progress(false)}
      </div>
    )
  }
  if (view.status === 'error') {
    if (view.signedOut && !cache.hadAccess) return null   // not a reviewer: an expired session must not make a panel appear
    return (
      <div data-ai-grammar-panel className={shell}>
        {announcer}
        <p className="text-sm text-gray-700">{view.message}</p>
        <button type="button" disabled={busy} onClick={() => load(key, true)} className={cn('text-sm underline disabled:opacity-50', TAP_ALWAYS)}>Try again</button>
      </div>
    )
  }

  // Never "clean" while anything is unchecked, whatever the reason.
  const unchecked = view.uncheckedFields
  // Ruling F7: once the bounded poll is exhausted, do not promise it "updates by itself".
  const limited = view.checking
    ? (pollGaveUp
      ? 'Still being checked elsewhere — use Check again to look for the result.'
      : 'Another check of this report is still running — this updates by itself.')
    : view.paused
      // The resume day is the server's (1st of the next PHT month); an older reply without it names no date.
      ? (view.pausedUntil
        ? <>Paused until <PhtDate ymd={view.pausedUntil} /> — monthly AI budget reached. Only suggestions made before the pause are shown.</>
        : 'Paused — monthly AI budget reached. Only suggestions made before the pause are shown.')
      : view.notConfigured
        ? 'AI checks are not configured — existing suggestions only.'
        : unchecked > 0
          ? `${unchecked} field${unchecked === 1 ? '' : 's'} not checked yet.`
          : null
  const canRecheck = pollGaveUp || (!view.checking && !view.notConfigured && (view.paused || unchecked > 0))
  const readyRev = view.rev
  const pausedPhase = pausedTry.key === keyFor(readyRev) ? pausedTry.phase : 'idle'
  const recheckingHere = rechecking?.key === keyFor(readyRev)
  // A `checking` view takes the old loading path (no keepShown): its `checkingKey` goes null and back, which restarts an exhausted poll.
  const recheck = canRecheck
    ? <button type="button" disabled={busy || pausedPhase === 'checking' || recheckingHere} onClick={() => (view.paused ? checkPausedAgain(keyFor(readyRev)) : load(keyFor(readyRev), true, shown.origin === keyFor(readyRev) && shown.view === view && !view.checking))} className={cn('text-sm underline disabled:opacity-50', TAP_ALWAYS)}>Check again</button>
    : null
  const stillPaused = view.paused && pausedPhase === 'still'
    ? <p className="text-xs text-gray-600">Checked just now — still paused (monthly AI budget reached).</p>
    : null

  // The server-side `checking` poll: a bar only (no counter, no slow line — it can run ~100 s by design).
  const pollBar = checkingKey !== null && !pollGaveUp
    ? <AiCheckingBar compact={compact} label="Waiting for another check of this report" />
    : null

  if (view.items.length === 0) {
    if (!limited && view.checkedFields === 0 && done.length === 0) return announce !== '' ? announcer : null
    return (
      <div data-ai-grammar-panel className={shell}>
        {announcer}
        {limited
          ? <p className="text-sm text-amber-900">{limited}</p>
          : <p className="text-sm text-green-800">✓ AI grammar check: no corrections needed.</p>}
        {pollBar}
        {progress(true)}
        {stillPaused}
        {recheck}
        {done.length > 0 && <p className="text-xs text-gray-600">{done.join(' · ')}</p>}
      </div>
    )
  }

  const safe = view.items.filter((i) => i.driftFlags.length === 0)
  const flagged = view.items.length - safe.length
  const one = (i: SuggestionItem, finalText: string) => [{ checkId: i.checkId, finalText, label: i.label }]

  return (
    <div data-ai-grammar-panel className={shell}>
      {announcer}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-violet-900">
          AI grammar check · {view.items.length} of {view.checkedFields} fields have suggestions
        </p>
        {safe.length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => apply(safe.map((i) => ({ checkId: i.checkId, finalText: i.suggested, label: i.label })))}
            className={cn(btn, 'border-green-700 bg-green-700 text-white')}
          >
            {flagged > 0 ? `Approve ${safe.length} · ${flagged} needs a look` : 'Approve all remaining'}
          </button>
        )}
      </div>
      {limited && <p className="text-xs text-amber-900">{limited}</p>}
      {pollBar}
      {progress(true)}
      {stillPaused}
      {recheck}
      {lostOp && (
        <p className="text-sm text-amber-900">
          Couldn&apos;t confirm the change was saved.{' '}
          <button type="button" className={cn('underline', TAP_ALWAYS)} onClick={() => send(lostOp.op, lostOp.labels)}>Retry</button>
        </p>
      )}
      {done.length > 0 && <p className="text-xs text-gray-600">{done.join(' · ')}</p>}
      {view.items.map((i) => (
        <SuggestionCard
          key={i.checkId}
          label={i.label}
          original={i.original}
          suggested={i.suggested}
          categories={i.categories}
          driftFlags={i.driftFlags}
          missingNumbers={i.missingNumbers}
          missingNames={i.missingNames}
          writerKept={i.writerKept}
          compact={compact}
          renderActions={(a) => (a.mode === 'edit' ? (
            <>
              <button
                type="button"
                disabled={busy || a.draft.trim() === ''}
                onClick={() => (lfNewlines(a.draft) === lfNewlines(i.original) ? reject(i.checkId, i.label) : apply(one(i, a.draft)))}
                className={cn(btn, 'border-gray-900 bg-gray-900 text-white')}
              >Save</button>
              <button type="button" disabled={busy} onClick={a.cancelEdit} className={btn}>Cancel</button>
            </>
          ) : (
            <>
              <button type="button" disabled={busy} onClick={() => apply(one(i, i.suggested))} className={cn(btn, 'border-green-700 bg-green-700 text-white')}>Approve</button>
              <button type="button" disabled={busy} onClick={a.startEdit} className={btn}>Edit</button>
              <button type="button" disabled={busy} onClick={() => reject(i.checkId, i.label)} className={cn(btn, 'border-red-200 text-red-700')}>Reject</button>
            </>
          ))}
        />
      ))}
    </div>
  )
}
