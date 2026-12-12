'use client'
// One source of truth for a report's narrative text on a page (spec §5.2): the
// view-mode fields, the edit form, the AI panel and the status actions all read
// it, and every successful write (AI apply/reject result, form save, a
// revalidated page) pushes the new text + rev. Older or equal revs are ignored.
//
// It also owns the page's AI review-request cache. getGrammarReview may reserve
// budget and make a PAID model call, and the panel is unmounted while the form
// is in Edit mode — so the "already requested" memory must live up here, above
// that boundary, or Edit → Cancel during a check pays for the check twice
// (Codex 3a plan review finding 2). The server guard (ai_grammar_reserve_review)
// covers other tabs and reloads.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { NarrativeField, NarrativeValues } from '@/lib/reports/narrative-fields'
import type { GrammarReviewView } from '@/lib/ai-grammar/review'

/** A view the page has published for a key, stamped with the sequence number of the request that produced it. */
export type PublishedView = { seq: number; view: GrammarReviewView }

/** The report-level DENIAL LATCH (3a Codex recheck 2, D1/D2): the last terminal server denial
 *  (hidden / ineligible / not_configured) the page has seen, the key it was observed on and a stamp
 *  taken when it ARRIVED. While it is set the nudge count is 0 and the panel shows nothing — or, for a viewer
 *  who had access (`hadAccess`) and a hidden / not_configured denial, a one-line "not available right now"
 *  with a Check again button (a forced read is the only way back short of a rev / status change). */
export type DenialLatch = { view: GrammarReviewView; seq: number; key: string }

export type ReviewCache = {
  /** The review request promise per `${kind}:${reportId}:${rev}:${eligibilityKey}`. */
  reviews: Map<string, Promise<GrammarReviewView>>
  /** The newest view published per key (incl. apply/reject/conflict responses), with its stamp. Only ready views live here. */
  published: Map<string, PublishedView>
  /** Stamp each review READ carries — set when the read STARTS. */
  stamps: WeakMap<Promise<GrammarReviewView>, number>
  /** Review promises that have settled, fulfilled or rejected. A JOINED settled promise means no request is in flight. */
  settled: WeakSet<Promise<GrammarReviewView>>
  /** Monotonic counter. Asymmetric on purpose: a READ (load / poll / re-check) takes its number when it STARTS
   *  (it may have read pre-commit state); a mutation reply takes its number when it ARRIVES (a post-commit snapshot). */
  seq: number
  /** Start order of mutations (apply / reject): the server handles them in that order, so a reply from an earlier one never beats a later one's. */
  mutations: number
  /** The highest mutation start-number whose reply has already arrived. */
  maxMut: number
  /** The report-level denial latch (one per page, whatever the key/rev). See `publishView`. */
  denial: DenialLatch | null
  /** This page has ACCEPTED a `ready` view at least once (a read or a mutation reply) — i.e. the viewer is a
   *  reviewer. Set by `publishView`, never cleared for the life of the page, and it lives here (above the
   *  view/edit boundary) so an Edit → Cancel remount keeps it. It is what lets the panel say "not available
   *  right now" with a Check again button after a denial (and show a signed-out error): a viewer who never had
   *  access must never see an AI panel appear because of either. */
  hadAccess: boolean
  listeners: Set<() => void>
  /** Decisions (apply / reject) started on this cache whose request has not settled yet. The UIR queue's row bridge reads
   *  it on unmount: while it is above 0 the bridge keeps listening so a late reply still reaches the chip. */
  inFlight: number
}
export function newReviewCache(): ReviewCache {
  return { reviews: new Map(), published: new Map(), stamps: new WeakMap(), settled: new WeakSet(), seq: 0, mutations: 0, maxMut: 0, denial: null, hadAccess: false, listeners: new Set(), inFlight: 0 }
}

/** The next stamp. A read takes it when it STARTS, a mutation reply when it ARRIVES: any read that
 *  started before a mutation reply arrived may have read before that mutation committed, so the
 *  reply (post-commit) outranks it; any read that starts afterwards outranks the reply. A denial
 *  takes it when it ARRIVES too (it is the newest thing the server has said). */
export const nextStamp = (cache: ReviewCache): number => ++cache.seq

/** A server denial (switch Off / access lost, the report left eligibility, no key): terminal — it sets
 *  the report's denial latch. `error` and `loading` are transient and never do. */
export const isDenial = (v: { status: string }): boolean =>
  v.status === 'hidden' || v.status === 'ineligible' || v.status === 'not_configured'

/** Publish a view. `entry` is what stands afterwards (undefined: nothing to show for this
 *  view), `accepted` says whether this view is it. Accepted views are announced to every
 *  subscribed (mounted) panel, so a reply that lands after an Edit → Cancel remount still reaches
 *  the panel that is on screen (3a Codex C3).
 *
 *  DENIALS (3a Codex recheck 2, D1/D2) are a report-level LATCH, not a per-key entry. Any denial
 *  reply — a read or a mutation reply — sets (or refreshes) `cache.denial` whatever its stamp:
 *  ordering never refuses a denial. Its stamp is taken HERE, at arrival. A denial is a statement
 *  about the report, so it must outlive the narrative revision it was observed on (D1: an apply
 *  commits rev 4 while the denial sits on the rev-3 key) and outrank overlapping replies whatever
 *  order they land in (D2: a read that started before a mutation reply arrived).
 *  While latched, only a READ clears it, and only a `ready` read that STARTED after the latch was
 *  last set (read stamp > latch stamp): a read that started earlier may have read before the denial
 *  and is refused outright. A forced "Check again" read starts after the latch, so a `ready` reply
 *  clears it here like any other. A mutation reply never clears it (a mutation commits only while
 *  eligible, so its reply says nothing about the state afterwards): it still publishes under its key
 *  (the data is there once a later read clears the latch) and the caller still pushes its text into
 *  the page.
 *
 *  Ready views otherwise order by stamp: a late OLDER reply (smaller stamp than what is already
 *  published for the key) never overwrites a newer one. `mut` marks a mutation reply (its
 *  start-order number): an earlier mutation's reply never beats a later one's that already arrived
 *  (the server handled them in start order).
 *
 *  `hadAccess` is set whenever a `ready` view is ACCEPTED (stands as published), read or mutation reply;
 *  a refused one (older than the latch, an older mutation, an older stamp) says nothing and leaves it alone. */
export function publishView(
  cache: ReviewCache, key: string, seq: number, view: GrammarReviewView, mut?: number,
): { accepted: boolean; entry: PublishedView | undefined } {
  if (isDenial(view)) {
    if (mut !== undefined && mut > cache.maxMut) cache.maxMut = mut
    const latch: DenialLatch = { view, seq: nextStamp(cache), key }
    cache.denial = latch
    for (const fn of [...cache.listeners]) fn()
    return { accepted: true, entry: { seq: latch.seq, view } }
  }
  const cur = cache.published.get(key)
  if (mut !== undefined) {
    if (mut < cache.maxMut) return { accepted: false, entry: cur }
    cache.maxMut = mut
  } else if (cache.denial) {
    if (seq <= cache.denial.seq) return { accepted: false, entry: undefined }   // started before the denial: ignored, latch stays
    cache.denial = null                                                         // an authorized read that started after it
  }
  if (cur && cur.seq > seq) {
    if (mut === undefined) for (const fn of [...cache.listeners]) fn()          // the latch may have just cleared
    return { accepted: false, entry: cur }
  }
  const entry = { seq, view }
  cache.published.set(key, entry)
  if (view.status === 'ready') cache.hadAccess = true
  for (const fn of [...cache.listeners]) fn()
  return { accepted: true, entry }
}

/** Tell every listener the cache changed without publishing a view (e.g. an in-flight decision settled). */
export function notifyReviews(cache: ReviewCache): void {
  for (const fn of [...cache.listeners]) fn()
}

export function subscribeReviews(cache: ReviewCache, fn: () => void): () => void {
  cache.listeners.add(fn)
  return () => { cache.listeners.delete(fn) }
}

export type ReportTextCtx = {
  values: NarrativeValues
  rev: number
  pendingCount: number
  setPendingCount: (n: number) => void
  /** The fields the pending suggestions are on (U4: the nudge names them). Published by the mounted panel from its OWN already-loaded view; reset with the count. */
  pendingFields: NarrativeField[]
  setPendingFields: (f: NarrativeField[]) => void
  applyServerUpdate: (values: NarrativeValues, rev: number) => void
  reviewCache: ReviewCache
}
const ReportTextContext = createContext<ReportTextCtx | null>(null)

export function ReportTextProvider({ initialValues, initialRev, children }: {
  initialValues: NarrativeValues
  initialRev: number
  children: ReactNode
}) {
  const [state, setState] = useState({ values: initialValues, rev: initialRev })
  const [pendingCount, setPendingCount] = useState(0)
  const [pendingFields, setPendingFieldsState] = useState<NarrativeField[]>([])
  // Same list (order included) ⇒ keep the old array, so a repeated reset to [] never re-renders the page.
  const setPendingFields = useCallback((f: NarrativeField[]) => {
    setPendingFieldsState((prev) => (prev.length === f.length && prev.every((x, i) => x === f[i]) ? prev : f))
  }, [])
  // Created once (lazy initializer, no clock read) and never replaced.
  const [reviewCache] = useState(newReviewCache)

  // A revalidated page brings newer server props — adopt them (never older).
  useEffect(() => {
    setState((s) => (initialRev > s.rev ? { values: initialValues, rev: initialRev } : s))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initialValues is a fresh object every render; the rev is the version
  }, [initialRev])

  const applyServerUpdate = useCallback((values: NarrativeValues, rev: number) => {
    setState((s) => (rev > s.rev ? { values: { ...s.values, ...values }, rev } : s))
  }, [])

  const value = useMemo<ReportTextCtx>(
    () => ({ values: state.values, rev: state.rev, pendingCount, setPendingCount, pendingFields, setPendingFields, applyServerUpdate, reviewCache }),
    [state, pendingCount, pendingFields, setPendingFields, applyServerUpdate, reviewCache],
  )
  return <ReportTextContext.Provider value={value}>{children}</ReportTextContext.Provider>
}

/** Null outside a provider — consumers fall back to their own props. */
export function useReportText(): ReportTextCtx | null {
  return useContext(ReportTextContext)
}
