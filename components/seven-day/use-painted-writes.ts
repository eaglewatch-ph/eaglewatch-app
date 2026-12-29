'use client'

// Paint-after-write (h22), shared by the 7th-Day Duty tab and the approvals list: a finished write shows the day it re-read (else its new status
// and version) at once, so Copy right after a write has the new decision / reason; the action has already revalidated the page. The painted
// values are dropped as soon as the server sends fresh data (`fresh` / `alsoFresh` / `moreFresh` change identity). A painted day is used only
// over an OLDER version: an answer that arrives after fresher data never hides it.
import { useCallback, useEffect, useState } from 'react'
import type { SevenDayAdvance, SevenDayDay, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'
import type { WriteDone } from './helpers'

type Override = { status: SevenDayStatus; version: number; day: SevenDayDay | null; filing: boolean }

function painted(g: SevenDayGroup, overrides: Record<string, Override>, filings: boolean): SevenDayGroup {
  return {
    ...g, days: g.days.map((d) => {
      const o = overrides[d.id]
      if (!o || o.version <= d.version || (o.filing && !filings)) return d
      return o.day ?? { ...d, status: o.status, version: o.version, ...(o.filing ? { current_submission: null, current_decision: null, overdue: false } : {}) }
    }),
  }
}

export function usePaintedWrites(fresh: unknown, alsoFresh?: unknown, moreFresh?: unknown) {
  const [overrides, setOverrides] = useState<Record<string, Override>>({})
  const [advanceOverrides, setAdvanceOverrides] = useState<Record<string, { status: SevenDayAdvance['status']; version: number }>>({})
  const [requestedGuards, setRequestedGuards] = useState<Set<string>>(new Set())
  useEffect(() => { setOverrides({}); setAdvanceOverrides({}); setRequestedGuards(new Set()) }, [fresh, alsoFresh, moreFresh])

  const paint = useCallback((g: SevenDayGroup) => painted(g, overrides, true), [overrides])
  // For a list of filed cases: a filing is left to the fresh read, which brings the case there with its reason.
  const paintDecisions = useCallback((g: SevenDayGroup) => painted(g, overrides, false), [overrides])
  const paintAdvance = useCallback((a: SevenDayAdvance): SevenDayAdvance => (advanceOverrides[a.id] ? { ...a, ...advanceOverrides[a.id] } : a), [advanceOverrides])

  const onDone = useCallback((done: WriteDone) => {
    if (done.kind === 'days') setOverrides((o) => ({ ...o, ...Object.fromEntries(done.rows.map((r) => [r.id, { status: r.status, version: r.version, day: r.day ?? null, filing: !!done.filing }])) }))
    else {
      setAdvanceOverrides((o) => ({ ...o, [done.row.id]: { status: done.row.status, version: done.row.version } }))
      setRequestedGuards((s) => new Set(s).add(done.guardId))
    }
  }, [])

  return { paint, paintDecisions, paintAdvance, onDone, requestedGuards }
}
