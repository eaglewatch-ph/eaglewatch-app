'use client'
// Undecided-suggestion counts for the UIR queue's rows (3c): ONE read-only counts call for the first
// PENDING_COUNT_MAX_IDS pending rows, plus publish(id, n) — how a row's decision reaches its chip (UirRowCountBridge
// calls it whenever the row's review cache publishes a view, INCLUDING a decision that finishes after the side
// sheet was closed). Chips are a convenience: any failure reads as "no chip", never an error.
//
// ORDERING (Codex plan review 1, finding 4). Every batch request and every publish takes a number from ONE counter:
// a batch gets its number when it STARTS, a publish when it is made. A publish made after a batch started beats that
// (older) batch's value for the id, whenever the batch lands; a batch that started after a publish beats the publish,
// because accepting it RETIRES that publish (for the ids it asked about). A publish for an id the batch never asked
// about (past the first PENDING_COUNT_MAX_IDS) is the only truth for that row and stays.
// RETIREMENT (Codex recheck 2, finding 3): when a batch is ACCEPTED, every publish it supersedes (same id, older number) is
// deleted for good — not merely hidden while that batch is current — so it can never come back when the id set changes, when
// the replacement request fails, or after a disable/enable. Disabling clears every publish. What survives is exactly what is
// newer than the last accepted batch for its id.
// So neither "the single-row result arrived before the batch" nor "the batch arrived after the single-row result"
// can leave an already-decided suggestion advertised. A batch for ids the page has since left is dropped (key).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PENDING_COUNT_MAX_IDS } from '@/lib/ai-grammar/config'
import { fetchGrammarPendingCounts } from './grammar-fetch'

const EMPTY: Record<string, number> = {}

export function useUirPendingCounts(ids: readonly string[], enabled: boolean): { counts: Record<string, number>; publish: (id: string, n: number) => void } {
  const key = ids.join(',')
  const gen = useRef(0)
  const [batch, setBatch] = useState<{ key: string; counts: Record<string, number> } | null>(null)
  const [published, setPublished] = useState<Record<string, { n: number; gen: number }>>({})

  useEffect(() => {
    // Forget the earlier batch first: a disable/enable or an id-set round trip must never show old chips.
    setBatch(null)
    if (!enabled) { setPublished({}); return }          // disabled: nothing published before this may ever come back
    if (key === '') return
    const mine = ++gen.current
    const asked = key.split(',').slice(0, PENDING_COUNT_MAX_IDS)
    let live = true
    fetchGrammarPendingCounts('uir', asked)
      .then((r) => {
        if (!(live && 'ok' in r && r.ok)) return
        setBatch({ key, counts: r.data })
        // RETIRE every publish this accepted batch supersedes (same id, older number): gone for good.
        setPublished((p) => { const next = { ...p }; for (const id of asked) if (next[id] && next[id].gen < mine) delete next[id]; return next })
      })
      .catch(() => { /* no chips */ })
    return () => { live = false }
  }, [key, enabled])

  const publish = useCallback((id: string, n: number) => {
    if (!enabled) return
    const g = ++gen.current
    setPublished((p) => ({ ...p, [id]: { n, gen: g } }))
  }, [enabled])

  const counts = useMemo(() => {
    if (!enabled) return EMPTY
    const fresh = batch?.key === key ? batch : null
    const out: Record<string, number> = fresh ? { ...fresh.counts } : {}
    for (const [id, p] of Object.entries(published)) out[id] = p.n   // every SURVIVING publish: retirement (above) is the only ordering mechanism
    return out
  }, [enabled, batch, published, key])

  return { counts, publish }
}
