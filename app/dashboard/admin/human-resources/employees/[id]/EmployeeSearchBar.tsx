'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { searchEmployees, type EmployeeSearchResult } from '@/lib/employee-search'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

// Kept exported because external callers (page.tsx) still import the type.
// Same shape as before — internal results are mapped from EmployeeSearchResult.
export type RosterEntry = {
  id: string
  full_name: string
  guard_code: string
  detachment_name: string
}

const MAX_RESULTS = 12
const MIN_QUERY_LEN = 2
const DEBOUNCE_MS = 250

export default function EmployeeSearchBar({
  currentId,
}: {
  currentId: string
}) {
  const router = useRouter()
  const [q, setQ] = useState('')
  const [results, setResults] = useState<RosterEntry[]>([])
  const [open, setOpen] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [loading, setLoading] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [])

  // Debounced server-side search. Was a client-side filter over 3K
  // pre-loaded rows; now hits an indexed `ilike` server query that returns
  // at most MAX_RESULTS matches per keystroke.
  useEffect(() => {
    const trimmed = q.trim()
    if (trimmed.length < MIN_QUERY_LEN) {
      setResults([])
      setLoading(false)
      return
    }
    setLoading(true)
    const t = setTimeout(async () => {
      try {
        const rows = await searchEmployees(trimmed, { activeOnly: false, limit: MAX_RESULTS })
        const filtered = rows.filter((r: EmployeeSearchResult) => r.id !== currentId)
        setResults(filtered.map((r) => ({
          id: r.id,
          full_name: r.full_name,
          guard_code: r.guard_code ?? '',
          detachment_name: r.detachment_name ?? '',
        })))
        setActiveIdx(0)
      } catch {
        setResults([])
      } finally {
        setLoading(false)
      }
    }, DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [q, currentId])

  function go(id: string) {
    setOpen(false)
    setQ('')
    router.push(`/dashboard/admin/human-resources/employees/${id}`)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // type="search" makes the browser clear the text on Escape; keep the old behaviour (only close the list).
    if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
      return
    }
    if (!open || results.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => Math.min(i + 1, results.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const pick = results[activeIdx]
      if (pick) go(pick.id)
    }
  }

  return (
    <div ref={wrapRef} className="relative w-full sm:w-80 md:w-96">
      <div className="relative">
        <svg
          className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none"
          aria-hidden="true"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
        </svg>
        <Input
          type="search"
          value={q}
          onChange={(e) => {
            setQ(e.target.value)
            setOpen(true)
          }}
          onFocus={() => q && setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search by guard code, name, or detachment…"
          aria-label="Search employees by guard code, name, or detachment"
          className={cn(TAP_MD, 'w-full pl-9 pr-9 bg-card [&::-webkit-search-cancel-button]:appearance-none')}
        />
        {q && (
          <button
            type="button"
            onClick={() => {
              setQ('')
              setOpen(false)
            }}
            className={cn(TAP_ICON_MD, 'absolute right-2 top-1/2 -translate-y-1/2 flex items-center justify-center text-muted-foreground hover:text-foreground')}
            aria-label="Clear"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>

      {open && q.trim().length >= MIN_QUERY_LEN && (
        <div className="absolute z-30 left-0 right-0 mt-1 bg-card border rounded-lg shadow-lg overflow-hidden">
          {loading ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">Searching…</p>
          ) : results.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground">No matching employees.</p>
          ) : (
            <ul className="max-h-80 overflow-y-auto divide-y">
              {results.map((r, i) => (
                <li key={r.id}>
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIdx(i)}
                    onClick={() => go(r.id)}
                    className={cn(TAP_MD, 'w-full text-left px-4 py-2 hover:bg-muted', i === activeIdx && 'bg-info-bg')}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground break-words">
                          {r.full_name || '—'}
                        </p>
                        <p className="text-xs text-muted-foreground break-words">
                          {r.detachment_name || 'No detachment'}
                        </p>
                      </div>
                      <span className="font-mono text-xs text-muted-foreground flex-shrink-0">
                        {r.guard_code || '—'}
                      </span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
