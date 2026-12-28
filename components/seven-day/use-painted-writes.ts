'use client'

// Paint-after-write (h22), shared by the 7th-Day Duty tab and the approvals list: a finished write shows the day it re-read (else its new status
// and version) at once, so Copy right after a write has the new decision / reason; the action has already revalidated the page. The painted
// values are dropped as soon as the server sends fresh data (`fresh` / `alsoFresh` change identity).
import { useCallback, useEffect, useState } from 'react'
import type { SevenDayAdvance, SevenDayDay, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'
import type { WriteDone } from './helpers'

export function usePaintedWrites(fresh: unknown, alsoFresh?: unknown) {
  const [overrides, setOverrides] = useState<Record<string, { status: SevenDayStatus; version: number; day: SevenDayDay | null }>>({})
  const [advanceOverrides, setAdvanceOverrides] = useState<Record<string, { status: SevenDayAdvance['status']; version: number }>>({})
  const [requestedGuards, setRequestedGuards] = useState<Set<string>>(new Set())
  useEffect(() => { setOverrides({}); setAdvanceOverrides({}); setRequestedGuards(new Set()) }, [fresh, alsoFresh])

  const paint = useCallback((g: SevenDayGroup): SevenDayGroup => ({
    ...g, days: g.days.map((d) => {
      const o = overrides[d.id]
      return o ? (o.day ?? { ...d, status: o.status, version: o.version }) : d
    }),
  }), [overrides])
  const paintAdvance = useCallback((a: SevenDayAdvance): SevenDayAdvance => (advanceOverrides[a.id] ? { ...a, ...advanceOverrides[a.id] } : a), [advanceOverrides])

  const onDone = useCallback((done: WriteDone) => {
    if (done.kind === 'days') setOverrides((o) => ({ ...o, ...Object.fromEntries(done.rows.map((r) => [r.id, { status: r.status, version: r.version, day: r.day ?? null }])) }))
    else {
      setAdvanceOverrides((o) => ({ ...o, [done.row.id]: { status: done.row.status, version: done.row.version } }))
      setRequestedGuards((s) => new Set(s).add(done.guardId))
    }
  }, [])

  return { paint, paintAdvance, onDone, requestedGuards }
}
