'use client'

import { useEffect, useRef, useState } from 'react'
import {
  searchDetachments,
  getDetachmentById,
  type DetachmentSearchResult,
  type DetachmentSearchOpts,
} from '@/lib/detachment-search'
import { getRecentDetachments, pushRecentDetachment, type RecentDetachment } from '@/lib/recent-detachments'
import { searchDetachmentsOffline } from '@/lib/offline/offline-search'
import { useOnlineStatus, isOnline } from '@/lib/offline/use-online-status'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

type Props = {
  // Form-input name. Hidden <input> emits the selected detachment's id.
  name: string
  // Current value (detachment id). Empty string = nothing selected.
  defaultValue?: string
  // Display label for the initially-selected detachment.
  defaultLabel?: string
  // Optional secondary label (typical: "City · Area" or client name).
  defaultSubLabel?: string
  placeholder?: string
  required?: boolean
  searchOpts?: DetachmentSearchOpts
  onChange?: (detachment: DetachmentSearchResult | null) => void
  className?: string
  // When set, remember recently-picked detachments (per-browser, keyed by this
  // string) and show them as one-tap chips before any query is typed. Use a
  // distinct key per flow (e.g. 'movement' vs 'assignment').
  recentKey?: string
  // Locks the control (no search, no "Change"). The hidden input still submits its current value.
  disabled?: boolean
}

const MIN_QUERY_LEN = 1
const DEBOUNCE_MS = 200

export default function DetachmentPicker({
  name,
  defaultValue = '',
  defaultLabel = '',
  defaultSubLabel = '',
  placeholder = 'Search detachment by name…',
  required,
  searchOpts,
  onChange,
  className,
  recentKey,
  disabled = false,
}: Props) {
  const [selected, setSelected] = useState<{ id: string; label: string; sub: string; status?: string | null } | null>(
    defaultValue ? { id: defaultValue, label: defaultLabel || '(loading…)', sub: defaultSubLabel } : null,
  )
  const [q, setQ] = useState('')
  const [results, setResults] = useState<DetachmentSearchResult[]>([])
  const [open, setOpen] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [loading, setLoading] = useState(false)
  const [fromCache, setFromCache] = useState(false)
  const online = useOnlineStatus()
  const wrapRef = useRef<HTMLDivElement>(null)
  // Bumped on every user pick/clear, so an id lookup started before one can tell
  // it is stale (see the defaultValue lookup effect).
  const userEdits = useRef(0)

  // Recently-picked detachments (per-browser MRU). Loaded AFTER mount so server
  // and first client render match (localStorage is client-only).
  const [recents, setRecents] = useState<RecentDetachment[]>([])
  useEffect(() => {
    if (recentKey) setRecents(getRecentDetachments(recentKey))
  }, [recentKey])

  // Resolve the initial label + status from the id when only `defaultValue` was
  // given (e.g. filter state rehydrated from the URL: the picker knows the id
  // but not the name). Without this the chip shows "(loading…)" forever. Also
  // hydrates `status` so a terminated selection can be badged below.
  // A parent that CLEARS the value clears the chip. `selected` is otherwise
  // seeded once from `defaultValue` and never looked at again, so "Reset all"
  // on a filter bar (or removing the store chip) left the picker still showing
  // the detachment the page was no longer filtered by. Keyed on `defaultValue`,
  // so a caller that passes a constant '' and lets the user pick is untouched:
  // the dep never changes, and the effect never re-runs after mount.
  useEffect(() => {
    if (!defaultValue) setSelected(null)
  }, [defaultValue])

  useEffect(() => {
    if (!defaultValue || defaultLabel) return
    let cancelled = false
    const editsAtStart = userEdits.current
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? null : getDetachmentById(defaultValue)))
      .then((d) => {
        if (cancelled || !d) return
        // The user cleared ("Change") or picked while this waited for the page to settle or
        // the lookup was in flight: keep their choice — overwriting it would re-submit the association they removed.
        // A parent-supplied id change is not a user edit, so it still lands.
        if (userEdits.current !== editsAtStart) return
        setSelected({
          id: d.id,
          label: d.name || '(unnamed)',
          sub: [d.city, d.area].filter(Boolean).join(' · ') || d.client_name || '',
          status: d.status,
        })
      })
      .catch(() => { /* offline / no access — leave the id-only chip */ })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultValue])

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [])

  useEffect(() => {
    const trimmed = q.trim()
    if (trimmed.length < MIN_QUERY_LEN) {
      setResults([])
      setLoading(false)
      setFromCache(false)
      return
    }
    setLoading(true)
    const t = setTimeout(async () => {
      const offlineNow = !isOnline()
      try {
        const rows = offlineNow
          ? await searchDetachmentsOffline(trimmed, searchOpts)
          : await searchDetachments(trimmed, searchOpts)
        setResults(rows)
        setFromCache(offlineNow)
        setActiveIdx(0)
      } catch {
        try {
          const rows = await searchDetachmentsOffline(trimmed, searchOpts)
          setResults(rows)
          setFromCache(true)
          setActiveIdx(0)
        } catch {
          setResults([])
          setFromCache(false)
        }
      } finally {
        setLoading(false)
      }
    }, DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [q, searchOpts, online])

  function pick(r: DetachmentSearchResult) {
    userEdits.current++
    const sub = [r.city, r.area].filter(Boolean).join(' · ') || r.client_name || ''
    setSelected({ id: r.id, label: r.name || '(unnamed)', sub, status: r.status })
    setQ('')
    setOpen(false)
    setResults([])
    if (recentKey) {
      pushRecentDetachment(recentKey, { id: r.id, name: r.name, status: r.status })
      setRecents(getRecentDetachments(recentKey))
    }
    onChange?.(r)
  }

  function clear() {
    userEdits.current++
    setSelected(null)
    setQ('')
    setResults([])
    onChange?.(null)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open || results.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => Math.min(i + 1, results.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const r = results[activeIdx]
      if (r) pick(r)
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  return (
    <div ref={wrapRef} className={`relative ${disabled ? 'opacity-60' : ''} ${className ?? ''}`} aria-disabled={disabled || undefined}>
      <input type="hidden" name={name} value={selected?.id ?? ''} required={required} />

      {selected ? (
        <div className="flex items-center gap-2 px-3 py-2 border border-gray-300 rounded-md bg-white">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-gray-900 truncate">
              {selected.label}
              {selected.status && selected.status !== 'operational' && selected.status !== 'single_post' && (
                <span className="ml-1.5 align-middle text-[10px] text-gray-500 bg-gray-100 px-1.5 py-0.5 rounded font-medium uppercase">
                  {selected.status}
                </span>
              )}
            </p>
            {selected.sub && (
              <p className="text-xs text-gray-500 truncate">{selected.sub}</p>
            )}
          </div>
          <button
            type="button"
            onClick={clear}
            disabled={disabled}
            className={`inline-flex items-center text-xs text-gray-500 hover:text-red-600 px-2 py-0.5 rounded hover:bg-gray-100 ${TAP_MD}`}
            aria-label="Clear selection"
          >
            Change
          </button>
        </div>
      ) : (
        <div className="relative">
          <svg
            className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
          </svg>
          <input
            type="text"
            value={q}
            onChange={(e) => {
              setQ(e.target.value)
              setOpen(true)
            }}
            onFocus={() => q.trim().length >= MIN_QUERY_LEN && setOpen(true)}
            onKeyDown={onKeyDown}
            disabled={disabled}
            placeholder={placeholder}
            className={`w-full pl-9 pr-3 py-2 text-base md:text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
          />
        </div>
      )}

      {!selected && recentKey && recents.length > 0 && q.trim().length < MIN_QUERY_LEN && (
        <div className="mt-2">
          <p className="text-[10px] uppercase tracking-wide font-medium text-gray-400 mb-1">Recently picked</p>
          <div className="flex flex-wrap gap-1.5">
            {recents.map((d) => (
              <button
                key={d.id}
                type="button"
                onClick={() => pick(d as DetachmentSearchResult)}
                className={`inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-white px-2.5 py-1 text-xs hover:border-blue-400 hover:bg-blue-50 ${TAP_MD}`}
              >
                <span className="font-medium text-gray-800 max-w-[12rem] truncate">{d.name}</span>
                {d.status && d.status !== 'operational' && d.status !== 'single_post' && (
                  <span className="text-[10px] text-gray-500 bg-gray-100 px-1.5 py-0.5 rounded font-medium uppercase">
                    {d.status}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {open && q.trim().length >= MIN_QUERY_LEN && !selected && (
        <div className="absolute z-30 left-0 right-0 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden">
          {loading ? (
            <p className="px-4 py-3 text-sm text-gray-400">Searching…</p>
          ) : results.length === 0 ? (
            <p className="px-4 py-3 text-sm text-gray-400">
              {fromCache ? 'No saved matches — reconnect to search all detachments.' : 'No matching detachments.'}
            </p>
          ) : (
            <>
              {fromCache && (
                <p className="px-4 py-2 text-[11px] font-medium text-amber-700 bg-amber-50 border-b border-amber-100">
                  Offline — showing saved list
                </p>
              )}
              <ul className="max-h-80 overflow-y-auto divide-y divide-gray-50">
                {results.map((r, i) => (
                  <li key={r.id}>
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIdx(i)}
                      onClick={() => pick(r)}
                      className={`w-full text-left px-4 py-2 hover:bg-gray-50 ${TAP_MD} ${
                        i === activeIdx ? 'bg-blue-50' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-gray-900 truncate">
                            {r.name || '—'}
                          </p>
                          <p className="text-xs text-gray-500 truncate">
                            {[r.city, r.area].filter(Boolean).join(' · ') || r.client_name || ''}
                          </p>
                        </div>
                        {r.status && r.status !== 'operational' && r.status !== 'single_post' && (
                          <span className="text-[10px] text-gray-500 bg-gray-100 px-1.5 py-0.5 rounded font-medium uppercase flex-shrink-0">
                            {r.status}
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  )
}
