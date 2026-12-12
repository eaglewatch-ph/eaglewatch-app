'use client'
// lib/stats/tiered-store.ts
// The client half of the tiered statistics load (design §6). Shared by the UIR and the
// Critical Incident statistics pages: both call one RPC that now accepts `p.keys`, so
// the page is painted from a small shell call and every other key arrives as its section
// comes within reach of the viewport.
//
// Three things this has to get right, each of which was a defect in an earlier draft:
//
//  1. ONE CALL PER SCROLL, NOT ONE PER SECTION. Every call re-pays the ~136 ms prelude
//     (`inp` + `gd_rows`), so eight section calls are slower in total than the single
//     call this design replaces (design D5). Requests are therefore collected for
//     `coalesceMs` and issued as one union.
//  2. A STALE RESPONSE MUST NOT LAND. Changing a filter starts a new window; a tier
//     response issued under the old one carries numbers for a page that no longer
//     exists. Every request is stamped with an epoch and dropped if it comes back late.
//  3. ONE FAILED TIER MUST NOT BLANK A PAINTED PAGE. A failure marks only the sections
//     that were waiting on it, with a retry; the shell's own error banner is separate.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

export type TierStatus = 'idle' | 'queued' | 'loading' | 'ready' | 'error'

export type TierPayload<R> = { current: Partial<R>; previous: Partial<R> | null }

export type TieredOptions<R extends object, S extends string> = {
  /** The shell tier, already fetched by the server component. */
  initial: TierPayload<R>
  keysBySection: Record<S, readonly (keyof R & string)[]>
  /** Resolves with exactly the requested keys, or rejects. */
  fetchKeys: (keys: string[]) => Promise<TierPayload<R>>
  /** Keys the `previous` window is ever read for (design D6). */
  compareKeys: readonly (keyof R & string)[]
  /** Whether the compare window is on for this render. */
  comparing: boolean
  /** How long the queue collects before issuing one call. */
  coalesceMs?: number
}

export type TieredStats<R extends object, S extends string> = {
  current: Partial<R>
  previous: Partial<R> | null
  /** Everything in hand, typed as a complete result — null until `keys` are all present. */
  viewOf: (keys: readonly (keyof R & string)[]) => R | null
  /** The same for the compare window; null when not comparing or not yet in hand. */
  previousOf: (keys: readonly (keyof R & string)[]) => R | null
  view: (section: S) => R | null
  status: (section: S) => TierStatus
  /** Ask for a section's keys. Safe to call on every intersection event. */
  request: (section: S) => void
  /** Ask for a bare key list that belongs to no section (the summary card, a drill panel). */
  requestKeys: (keys: readonly (keyof R & string)[]) => void
  retry: (section: S) => void
  /** A filter changed: swap in the new shell payload and re-run everything asked for so far. */
  reset: (next: TierPayload<R>) => void
  /** Fold in a tier that was fetched outside the queue (the server component's second call). */
  merge: (next: TierPayload<R>) => void
  /** True while any tier call is in flight. */
  loading: boolean
}

const has = <R extends object>(o: Partial<R>, k: keyof R & string) => Object.prototype.hasOwnProperty.call(o, k)

export function useTieredStats<R extends object, S extends string>(
  { initial, keysBySection, fetchKeys, compareKeys, comparing, coalesceMs = 150 }: TieredOptions<R, S>,
): TieredStats<R, S> {
  const [payload, setPayload] = useState<TierPayload<R>>(initial)
  const [inflight, setInflight] = useState<readonly string[]>([])
  const [errorKeys, setErrorKeys] = useState<readonly string[]>([])

  // Refs carry everything the queue needs to decide synchronously, so two intersection
  // events in the same frame cannot both schedule the same key.
  const epoch = useRef(0)
  const payloadRef = useRef(payload)
  payloadRef.current = payload
  const inflightRef = useRef<Set<string>>(new Set())
  const queued = useRef<Set<string>>(new Set())
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Every key ever asked for, so a filter change can re-run them without the viewer
  // having to scroll the page again.
  const everAsked = useRef<Set<string>>(new Set())
  const fetchRef = useRef(fetchKeys)
  fetchRef.current = fetchKeys
  const comparingRef = useRef(comparing)
  comparingRef.current = comparing

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const flush = useCallback(() => {
    timer.current = null
    const keys = Array.from(queued.current)
    queued.current = new Set()
    if (keys.length === 0) return
    keys.forEach((k) => inflightRef.current.add(k))
    setInflight(Array.from(inflightRef.current))
    setErrorKeys((prev) => prev.filter((k) => !keys.includes(k)))
    const issued = epoch.current
    fetchRef.current(keys).then(
      (res) => {
        keys.forEach((k) => inflightRef.current.delete(k))
        if (issued !== epoch.current) return // a filter moved under us; these numbers are for a page that is gone
        setInflight(Array.from(inflightRef.current))
        setPayload((prev) => ({
          current: { ...prev.current, ...res.current },
          previous: res.previous ? { ...(prev.previous ?? {}), ...res.previous } : prev.previous,
        }))
      },
      () => {
        keys.forEach((k) => inflightRef.current.delete(k))
        if (issued !== epoch.current) return
        setInflight(Array.from(inflightRef.current))
        setErrorKeys((prev) => Array.from(new Set([...prev, ...keys])))
      },
    )
  }, [])

  const enqueue = useCallback((keys: readonly string[]) => {
    let added = false
    for (const k of keys) {
      everAsked.current.add(k)
      if (has(payloadRef.current.current, k as keyof R & string)) {
        // Present for `current`. It still has to be asked for again when the compare
        // window needs it and only the current window has it.
        if (!(comparingRef.current && compareKeys.includes(k as keyof R & string)
              && !has(payloadRef.current.previous ?? {}, k as keyof R & string))) continue
      }
      if (inflightRef.current.has(k) || queued.current.has(k)) continue
      queued.current.add(k)
      added = true
    }
    if (!added) return
    if (timer.current) return
    timer.current = setTimeout(flush, coalesceMs)
  }, [coalesceMs, compareKeys, flush])

  const missingFor = useCallback((keys: readonly (keyof R & string)[]) => {
    const p = payload
    return keys.filter((k) => !has(p.current, k)
      || (comparing && compareKeys.includes(k) && !has(p.previous ?? {}, k)))
  }, [payload, comparing, compareKeys])

  const viewOf = useCallback((keys: readonly (keyof R & string)[]): R | null => {
    if (keys.some((k) => !has(payload.current, k))) return null
    // The one cast in this file. It is sound exactly because of the line above: a card is
    // only handed the merged object once every key its section declares is present.
    return payload.current as R
  }, [payload])

  const previousOf = useCallback((keys: readonly (keyof R & string)[]): R | null => {
    const prev = payload.previous
    if (!prev) return null
    const wanted = keys.filter((k) => compareKeys.includes(k))
    if (wanted.some((k) => !has(prev, k))) return null
    return prev as R
  }, [payload, compareKeys])

  const view = useCallback((section: S) => viewOf(keysBySection[section]), [viewOf, keysBySection])

  const status = useCallback((section: S): TierStatus => {
    const keys = keysBySection[section]
    if (keys.length === 0) return 'ready'
    if (missingFor(keys).length === 0) return 'ready'
    if (keys.some((k) => errorKeys.includes(k))) return 'error'
    if (keys.some((k) => inflight.includes(k))) return 'loading'
    if (keys.some((k) => queued.current.has(k))) return 'queued'
    return 'idle'
  }, [keysBySection, missingFor, errorKeys, inflight])

  const request = useCallback((section: S) => { enqueue(keysBySection[section]) }, [enqueue, keysBySection])
  const requestKeys = useCallback((keys: readonly (keyof R & string)[]) => { enqueue(keys) }, [enqueue])
  const retry = useCallback((section: S) => {
    const keys = keysBySection[section]
    setErrorKeys((prev) => prev.filter((k) => !keys.includes(k as keyof R & string)))
    enqueue(keys)
  }, [enqueue, keysBySection])

  const merge = useCallback((next: TierPayload<R>) => {
    setPayload((prev) => ({
      current: { ...prev.current, ...next.current },
      previous: next.previous ? { ...(prev.previous ?? {}), ...next.previous } : prev.previous,
    }))
  }, [])

  const reset = useCallback((next: TierPayload<R>) => {
    epoch.current += 1
    inflightRef.current = new Set()
    queued.current = new Set()
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
    setInflight([])
    setErrorKeys([])
    payloadRef.current = next
    setPayload(next)
    const again = Array.from(everAsked.current)
    if (again.length) enqueue(again)
  }, [enqueue])

  return useMemo(() => ({
    current: payload.current,
    previous: payload.previous,
    viewOf, previousOf, view, status, request, requestKeys, retry, reset, merge,
    loading: inflight.length > 0,
  }), [payload, viewOf, previousOf, view, status, request, requestKeys, retry, reset, merge, inflight])
}
