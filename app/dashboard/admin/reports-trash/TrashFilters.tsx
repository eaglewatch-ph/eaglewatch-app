'use client'

import { useEffect, useState, useTransition } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { useUrlDraft } from '@/lib/use-url-draft'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { TrashTabKey } from '@/lib/reports/trash/config'

export default function TrashFilters({ tab }: { tab: TrashTabKey }) {
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()
  const [pending, startTransition] = useTransition()

  const [from, setFrom] = useState(sp.get('from') ?? '')
  const [to, setTo] = useState(sp.get('to') ?? '')

  // Keep from/to in sync if the URL changes underneath us (e.g. tab switch
  // resets filters, or the browser back button). `q` is NOT looped in here —
  // it's handled by its own useUrlDraft hook below. This bar only commits on
  // Enter/the Filter button (no debounce), but the same stale echo can still
  // land mid-word if the previous Enter's navigation is still in flight when
  // the user keeps typing — see lib/use-url-draft.ts ("eats keystrokes" bug).
  useEffect(() => {
    setFrom(sp.get('from') ?? '')
    setTo(sp.get('to') ?? '')
  }, [sp])

  // Builds and navigates to the full filter URL. `overrides.q` lets `apply()`
  // pass the just-committed search text before this render's `qField.draft`
  // would otherwise reflect it.
  function applyWith(overrides: { q?: string }) {
    const nextQ = (overrides.q ?? qField.draft).trim()
    const next = new URLSearchParams()
    next.set('tab', tab)
    if (nextQ) next.set('q', nextQ)
    if (from) next.set('from', from)
    if (to) next.set('to', to)
    // page intentionally dropped → back to page 1
    startTransition(() => router.push(`${pathname}?${next.toString()}`))
  }

  // debounceMs: 0 — this bar commits manually (Enter / Filter button), not
  // on a timer. `commit()` still gets you the echo-guard.
  const qField = useUrlDraft(sp.get('q') ?? '', (value) => applyWith({ q: value }), { debounceMs: 0 })

  const hasFilters = !!(qField.draft.trim() || from || to)

  function apply() {
    qField.commit(qField.draft)
  }

  function clearAll() {
    // A full reset — unlike apply()/applyWith(), deliberately NOT built from
    // current state (from/to haven't re-rendered as '' yet at this point in
    // the handler, so reading them here would resurrect the just-cleared
    // values into the "cleared" URL).
    qField.markCommitted('')
    qField.setDraft('')
    setFrom('')
    setTo('')
    startTransition(() => router.push(`${pathname}?tab=${tab}`))
  }

  return (
    <div className="flex flex-wrap items-end gap-2 rounded-lg border border-zinc-200 bg-white p-3">
      <label className="flex min-w-[220px] flex-1 flex-col gap-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Search
        </span>
        <Input
          type="text"
          value={qField.draft}
          onChange={(e) => qField.setDraft(e.target.value)}
          placeholder="Report ref or guard / SA name…"
          onKeyDown={(e) => {
            if (e.key === 'Enter') apply()
          }}
          className={TAP_MD}
        />
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Deleted from
        </span>
        <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={cn(TAP_MD, 'w-[150px]')} />
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Deleted to
        </span>
        <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={cn(TAP_MD, 'w-[150px]')} />
      </label>

      <div className="flex items-center gap-2">
        <Button type="button" onClick={apply} disabled={pending} size="sm" className={TAP_MD}>
          {pending ? 'Filtering…' : 'Filter'}
        </Button>
        {hasFilters && (
          <Button type="button" onClick={clearAll} disabled={pending} variant="ghost" size="sm" className={TAP_MD}>
            Clear
          </Button>
        )}
      </div>
    </div>
  )
}
