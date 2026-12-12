'use client'
// Carries ONE queue row's undecided-suggestion count from its review cache to the queue's chips (3c, Codex review 1 #4).
// Listens to the cache — every view anyone publishes for the row (a read, an apply/reject reply, a conflict view) —
// instead of to the panel, so a decision that completes AFTER the side sheet was closed (the panel is unmounted,
// the provider is not) still reaches the chip. Renders nothing; place it NEXT TO the sheet, inside the row's provider.
//
// The row's provider (and this bridge) is unmounted by the queue's table ↔ cards switch, so a decision still in flight
// when that happens would reply into a cache nobody listens to (Codex review 1 P2). The bridge therefore LINGERS: if a
// decision is in flight (cache.inFlight > 0) at cleanup it keeps listening — `publish` belongs to the queue, which
// outlives the row — and unsubscribes itself once the last decision settles. The cache is deliberately NOT shared across
// the switch (Codex recheck): a shared cache would keep a denial from a past Pending stint and an old rev's view alive
// for a row that remounts, and a late reply would update a provider that is gone. Each mount starts with a fresh cache.
import { useEffect } from 'react'
import { subscribeReviews, useReportText, type PublishedView } from './ReportTextProvider'

/** `settled`: no decision is in flight on the row's cache at the time of the push (the AI-suggestions filter only
 *  drops a row from the list once its last decision has settled). `source`: a DENIAL push (access lost / switch Off)
 *  is not a resolution — it still zeroes the chip, but it must never change the filtered list's membership. */
export type RowCountSource = 'ready' | 'denied'
export type PublishRowCount = (id: string, n: number, settled: boolean, source: RowCountSource) => void

export default function UirRowCountBridge({ id, publish }: { id: string; publish: PublishRowCount }) {
  const cache = useReportText()?.reviewCache
  useEffect(() => {
    if (!cache) return
    const push = () => {
      if (cache.denial) { publish(id, 0, cache.inFlight === 0, 'denied'); return }
      let newest: PublishedView | undefined
      for (const e of cache.published.values()) if (!newest || e.seq > newest.seq) newest = e
      if (newest && newest.view.status === 'ready') publish(id, newest.view.items.length, cache.inFlight === 0, 'ready')
    }
    push()   // a view published before this effect ran (the provider outlives the sheet)
    let unsub: (() => void) | null = null
    let lingering = false
    const listener = () => {
      push()
      if (lingering && cache.inFlight === 0 && unsub) { unsub(); unsub = null }   // last decision settled: done
    }
    unsub = subscribeReviews(cache, listener)
    return () => {
      if (cache.inFlight > 0) { lingering = true; return }   // keep listening; the listener unsubscribes
      if (unsub) { unsub(); unsub = null }
    }
  }, [cache, id, publish])
  return null
}
