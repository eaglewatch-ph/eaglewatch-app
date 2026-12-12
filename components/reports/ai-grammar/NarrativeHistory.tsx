'use client'
// Text history per narrative field (spec §5.4 as amended by the owner decision
// of 2026-10-05, §17.5.4). The server action returns [] for anyone who could
// not REVIEW this report and whenever the kind's review switch does not admit
// the viewer, so `enabled` is a network hint, not the gate. Per field the
// server sends the original text plus the latest 20 changes, NEWEST FIRST —
// entries[0] is the latest.
//
// Freshness (Codex 3a finding 6): re-read on every new narrative rev from the
// page's ReportTextProvider — an AI apply AND a plain form save — and drop any
// reply older than the latest request (`seq`), so a field edited by hand after
// an AI correction stops saying "AI-corrected".
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { getGrammarHistory } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import type { NarrativeField, ReportKind } from '@/lib/reports/narrative-fields'
import type { HistoryEntry, HistoryField } from '@/lib/ai-grammar/store'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { cn } from '@/lib/utils'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { useReportText } from './ReportTextProvider'

type Ctx = { fields: HistoryField[]; refresh: () => void }
const HistoryContext = createContext<Ctx | null>(null)
const NO_FIELDS: HistoryField[] = []

export function NarrativeHistoryProvider({ kind, reportId, enabled, children }: {
  kind: ReportKind; reportId: string; enabled: boolean; children: ReactNode
}) {
  const rev = useReportText()?.rev
  // History is ABOUT one (report, rev): fields read for another identity are
  // never shown (Codex recheck finding 3). A failed or refused re-read after a
  // rev change therefore shows NO link rather than the previous rev's
  // "AI-corrected", and disabling clears at once and voids any pending reply.
  const identity = `${kind}:${reportId}:${rev ?? ''}`
  const [loaded, setLoaded] = useState<{ identity: string; fields: HistoryField[] } | null>(null)
  const seq = useRef(0)
  const refresh = useCallback(() => {
    const mine = ++seq.current            // also voids any reply still in flight
    if (!enabled) { setLoaded(null); return }
    getGrammarHistory(kind, reportId)
      .then((r) => {
        if (mine !== seq.current) return
        setLoaded(r.ok ? { identity, fields: r.data } : null)
      })
      .catch(() => { if (mine === seq.current) setLoaded(null) })   // a convenience: no history, never a stale one
  }, [enabled, kind, reportId, identity])
  // Every new identity (an AI apply AND a plain form save move `rev`) and every
  // enabled change re-reads — or clears.
  // Only the first read waits for the page to finish streaming in
  // (lib/ui/stream-settled.ts); clearing is local, and every later re-read (a
  // rev change after a save) happens long after, so it fires at once as before.
  const settledRef = useRef(false)
  useEffect(() => {
    if (!enabled || settledRef.current) { refresh(); return }
    let live = true
    void whenStreamSettled().then(() => {
      settledRef.current = true
      if (live) refresh()
    })
    return () => { live = false }
  }, [refresh, enabled])
  const fields = enabled && loaded?.identity === identity ? loaded.fields : NO_FIELDS
  const value = useMemo(() => ({ fields, refresh }), [fields, refresh])
  return <HistoryContext.Provider value={value}>{children}</HistoryContext.Provider>
}

export function useNarrativeHistory(): Ctx | null {
  return useContext(HistoryContext)
}

const fmt = (iso: string) => formatPhtDateTime(iso, 'medium')

function entryLabel(e: HistoryEntry): string {
  if (e.source === 'manual') return 'Edited'
  const atFiling = e.aiStage === 'filing'
  if (e.source === 'ai_approved') return atFiling ? 'AI suggestion used at filing' : 'AI suggestion approved'
  return atFiling ? 'AI suggestion edited at filing' : 'AI suggestion edited'
}

export function NarrativeHistoryLink({ field }: { field: NarrativeField }) {
  const ctx = useNarrativeHistory()
  const h = ctx?.fields.find((x) => x.field === field)
  const latest = h?.entries[0]
  if (!h || !latest || latest.source === 'manual') return null
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={cn('mt-1 text-xs text-violet-700 hover:underline', TAP_ALWAYS)}>
          {latest.aiStage === 'filing' ? 'AI at filing' : 'AI-corrected'} · view original
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-2rem)] space-y-2 text-xs">
        <div>
          <p className="font-semibold text-gray-600">Original</p>
          <p className="whitespace-pre-wrap text-gray-800">{h.originalText ?? '—'}</p>
        </div>
        <ol className="space-y-1 text-gray-600">
          {h.entries.map((e, i) => (
            <li key={i}>{entryLabel(e)} · {e.actorName ?? 'System'} · {fmt(e.at)}</li>
          ))}
        </ol>
      </PopoverContent>
    </Popover>
  )
}
