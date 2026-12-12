'use client'
// Generic "rates for a date range" hook shared by the UIR Guards card (useUirGuardRates) and, later, other AI
// rate cards. One request per (from, to) from a route handler (never a Server Action — the page's tiered loads own
// that queue). The page's `to` is inclusive; ratesRangeFor turns it into the exclusive bound and refuses > 400 days
// WITHOUT asking. The request is abortable: a range change, an unmount or a StrictMode double effect aborts the
// previous request, and an aborted request neither updates state nor shows an error. A reply for a range the page
// has left is dropped. Denied and "no data" both arrive as an empty list.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ratesRangeFor } from '@/lib/ai-grammar/rates-range'

export type RatesState<Row> =
  | { status: 'off' }
  | { status: 'loading' }
  | { status: 'too_long' }
  | { status: 'error' }
  | { status: 'ready'; byId: Map<string, Row> }

export type RatesReplyShape<Row> = { ok?: boolean; data?: Row[]; error?: string }

export function useAiRates<Row>(opts: {
  fetcher: (range: { from: string; toExclusive: string }, signal: AbortSignal) => Promise<RatesReplyShape<Row>>
  keyOf: (r: Row) => string
  from: string
  to: string
  enabled: boolean
}): RatesState<Row> {
  const { from, to, enabled } = opts
  // Callers pass inline functions; keep the latest in refs so the effect depends only on the range. The refs are
  // written in a layout effect (never during render: an abandoned concurrent render must not leak its callbacks);
  // layout effects run before the passive fetch effect below, so the fetch always sees this render's functions.
  const { fetcher, keyOf: keyOfFn } = opts
  const fetcherRef = useRef(fetcher)
  const keyOfRef = useRef(keyOfFn)
  useLayoutEffect(() => {
    fetcherRef.current = fetcher
    keyOfRef.current = keyOfFn
  })

  const key = `${from}|${to}`
  const [loaded, setLoaded] = useState<{ key: string; state: RatesState<Row> } | null>(null)
  const plan = enabled ? ratesRangeFor(from, to) : ({ kind: 'invalid' } as const)
  const rangeFrom = plan.kind === 'ok' ? plan.range.from : null
  const rangeTo = plan.kind === 'ok' ? plan.range.toExclusive : null

  useEffect(() => {
    setLoaded(null)
    if (rangeFrom === null || rangeTo === null) return
    const ctl = new AbortController()
    fetcherRef.current({ from: rangeFrom, toExclusive: rangeTo }, ctl.signal)
      .then((r) => {
        if (ctl.signal.aborted) return
        if (r.ok && r.data) {
          const keyOf = keyOfRef.current
          setLoaded({ key, state: { status: 'ready', byId: new Map(r.data.map((row) => [keyOf(row), row])) } })
        } else setLoaded({ key, state: { status: 'error' } })
      })
      .catch(() => { if (!ctl.signal.aborted) setLoaded({ key, state: { status: 'error' } }) })
    return () => ctl.abort()
  }, [key, rangeFrom, rangeTo])

  if (!enabled || plan.kind === 'invalid') return { status: 'off' }
  if (plan.kind === 'too_long') return { status: 'too_long' }
  return loaded?.key === key ? loaded.state : { status: 'loading' }
}
