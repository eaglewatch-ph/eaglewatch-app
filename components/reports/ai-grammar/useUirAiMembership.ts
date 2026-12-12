'use client'
// Which Pending rows the "AI suggestions" filter has stopped matching since the server list was read (3d-2, Codex P2 5,
// R2 #3, Fable "denial is not resolution").
//
// While the filter is on, the server list is the WHOLE-section set of UIRs with an undecided suggestion. A decision made
// in the queue (apply / reject of the last suggestion) makes a row stop matching, but the list only knows after a
// reconciliation `router.refresh()`. Until then `gone` hides the row (list, selection, totals); the refresh is what makes
// the server agree.
//   * Only a SETTLED push (no decision in flight) from a READY view with n === 0 adds a row. A DENIED push (access lost /
//     switch Off) is not a resolution: it never changes membership and never starts a refresh. A push with n > 0 removes
//     the row again, whatever generation added it.
//   * Generations: every addition takes a number from `mutationGen`. A refresh records the number it COVERS when it
//     starts; when new server props land only entries with gen <= covered are dropped (the server has seen them). Rows
//     resolved while it was in flight stay hidden, and ONE trailing refresh follows. Wholesale reset on new props would
//     resurrect a row the server list (read before its decision) still contains.
//   * Several rows settling in the same tick share ONE refresh: the start is deferred to a microtask.
// With the filter off nothing is tracked and nothing refreshes.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PublishRowCount } from './UirRowCountBridge'

export function useUirAiMembership({ active, serverIds, serverProps, refresh }: {
  /** The filter is effective (`ai=1`, may review, server could compute the set). */
  active: boolean
  /** Ids of the server-supplied (filtered) Pending rows. */
  serverIds: readonly string[]
  /** Identity changes whenever fresh server props for the Pending list land. */
  serverProps: unknown
  refresh: () => void
}): { gone: ReadonlyMap<string, number>; onPush: PublishRowCount } {
  const [gone, setGone] = useState<ReadonlyMap<string, number>>(() => new Map())
  const goneRef = useRef<Map<string, number>>(new Map())
  const idsRef = useRef<ReadonlySet<string>>(new Set())
  idsRef.current = new Set(serverIds)
  const refreshRef = useRef(refresh); refreshRef.current = refresh
  const activeRef = useRef(active); activeRef.current = active
  const mutationGen = useRef(0)
  const inFlight = useRef(false)
  const covers = useRef(0)
  const trailing = useRef(false)
  const scheduled = useRef(false)
  const wantRefresh = useRef(false)

  const commit = useCallback(() => setGone(new Map(goneRef.current)), [])

  const startRefresh = useCallback(() => {
    inFlight.current = true
    covers.current = mutationGen.current
    refreshRef.current()
  }, [])

  const flush = useCallback(() => {
    scheduled.current = false
    if (!wantRefresh.current || !activeRef.current) return
    if (inFlight.current) { trailing.current = true; return }
    wantRefresh.current = false
    startRefresh()
  }, [startRefresh])

  const onPush = useCallback<PublishRowCount>((id, n, settled, source) => {
    if (!activeRef.current || source !== 'ready') return   // a denial is not a resolution
    if (n > 0) {
      if (goneRef.current.delete(id)) commit()
      return
    }
    if (!settled || goneRef.current.has(id) || !idsRef.current.has(id)) return
    goneRef.current.set(id, ++mutationGen.current)
    commit()
    wantRefresh.current = true
    if (!scheduled.current) { scheduled.current = true; queueMicrotask(flush) }
  }, [flush, commit])

  // Fresh server props: drop what the landed refresh covers; chain the one trailing refresh.
  const firstProps = useRef(true)
  useEffect(() => {
    if (firstProps.current) { firstProps.current = false; return }
    if (!inFlight.current) return
    inFlight.current = false
    let changed = false
    for (const [id, g] of goneRef.current) if (g <= covers.current) { goneRef.current.delete(id); changed = true }
    if (changed) commit()
    if (trailing.current) {
      trailing.current = false
      if (goneRef.current.size > 0) { wantRefresh.current = false; startRefresh() }
    }
  }, [serverProps, startRefresh, commit])

  // Filter turned off / unavailable / viewer left: forget everything.
  useEffect(() => {
    if (active) return
    goneRef.current = new Map(); inFlight.current = false; trailing.current = false; wantRefresh.current = false
    setGone((g) => (g.size === 0 ? g : new Map()))
  }, [active])

  return { gone, onPush }
}
