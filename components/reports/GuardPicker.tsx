'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { readAdmittedEmployees } from '@/lib/offline/offline-search'
import { useOnlineStatus } from '@/lib/offline/use-online-status'
import { choosePickerPool } from '@/lib/offline/offline-hydration'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface GuardOption {
  id: string
  full_name: string
  guard_code: string | null
}

interface Props {
  /** Hidden input name for the picked guard's UUID. Empty when free-text. */
  guardIdName: string
  /** Hidden input name for the guard's display name. Always set. */
  guardNameName: string
  /** Pool of pickable guards (parent fetches scoped to selected detachment). */
  guards: GuardOption[]
  /** Initial values (edit mode). */
  defaultGuardId?: string | null
  defaultGuardName?: string | null
  required?: boolean
  /** Notify parent so it can fetch this guard's noncompliance data. */
  onPick?: (guard: { id: string | null; name: string }) => void
}

export default function GuardPicker({
  guardIdName,
  guardNameName,
  guards,
  defaultGuardId,
  defaultGuardName,
  required,
  onPick,
}: Props) {
  const online = useOnlineStatus()
  const [pickedId, setPickedId] = useState<string>(defaultGuardId ?? '')
  const [search, setSearch] = useState('')
  const [freeText, setFreeText] = useState<string>(defaultGuardId ? '' : (defaultGuardName ?? ''))
  const [mode, setMode] = useState<'list' | 'free'>(defaultGuardId || guards.length > 0 ? 'list' : 'free')

  // Offline cold-open fallback: when the server-prefetched guard pool is empty,
  // hydrate it from the IndexedDB employee cache (seeded by PickerCacheSeeder
  // while online). The "Type guard name" free-text path remains the ultimate
  // fallback when the cache is also empty.
  const [cached, setCached] = useState<GuardOption[]>([])
  useEffect(() => {
    if (guards.length > 0 && online) return
    let alive = true
    // The roster is per-user: only the admitted reader (owner stamp == session cookie) returns it.
    readAdmittedEmployees().then((rows) => {
      if (alive) setCached(rows.map((r) => ({ id: r.id, full_name: r.full_name, guard_code: r.guard_code })))
    })
    return () => {
      alive = false
    }
  }, [guards.length, online])
  const pool = choosePickerPool(guards, cached, online)

  // When the offline cache hydrates an empty pool, surface the list picker once.
  // Mode defaulted to 'free' only because the prefetched pool was empty at mount;
  // once the cache fills, a pristine picker (no typed name, not edit mode) flips
  // to 'list' so the saved guards are one tap closer. One-shot ref so we never
  // yank a user who deliberately switched to free-text.
  const autoListDone = useRef(false)
  useEffect(() => {
    if (!autoListDone.current && cached.length > 0 && mode === 'free' && !freeText && !defaultGuardId) {
      autoListDone.current = true
      setMode('list')
    }
  }, [cached.length, mode, freeText, defaultGuardId])

  // If detachment changes upstream and the picked guard is no longer in the pool, clear it.
  useEffect(() => {
    if (pickedId && !pool.some((g) => g.id === pickedId)) {
      setPickedId('')
      onPick?.({ id: null, name: '' })
    }
  }, [pool, pickedId, onPick])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return pool
    return pool.filter(
      (g) =>
        g.full_name.toLowerCase().includes(q) ||
        (g.guard_code ?? '').toLowerCase().includes(q),
    )
  }, [search, pool])

  const pickedGuard = pool.find((g) => g.id === pickedId)
  const submittedName = mode === 'list' ? (pickedGuard?.full_name ?? '') : freeText.trim()

  function pickFromList(g: GuardOption) {
    setPickedId(g.id)
    setMode('list')
    onPick?.({ id: g.id, name: g.full_name })
  }

  function switchToFreeText() {
    setMode('free')
    setPickedId('')
    onPick?.({ id: null, name: freeText.trim() })
  }

  function switchToList() {
    setMode('list')
    setFreeText('')
    onPick?.({ id: pickedId || null, name: pickedGuard?.full_name ?? '' })
  }

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">
        Guard On Duty {required && <span className="text-red-500">*</span>}
      </label>

      <input type="hidden" name={guardIdName} value={mode === 'list' ? pickedId : ''} />
      <input
        type="hidden"
        name={guardNameName}
        value={submittedName}
        required={required}
      />

      <div className="border border-gray-300 rounded-xl overflow-hidden">
        <div className="flex border-b border-gray-200">
          <button
            type="button"
            onClick={switchToList}
            className={`flex-1 inline-flex items-center justify-center px-3 py-2 text-xs font-medium transition-colors ${TAP_MD} ${
              mode === 'list' ? 'bg-blue-50 text-blue-700' : 'text-gray-500 hover:bg-gray-50'
            }`}
          >
            Pick from list
          </button>
          <button
            type="button"
            onClick={switchToFreeText}
            className={`flex-1 inline-flex items-center justify-center px-3 py-2 text-xs font-medium border-l border-gray-200 transition-colors ${TAP_MD} ${
              mode === 'free' ? 'bg-blue-50 text-blue-700' : 'text-gray-500 hover:bg-gray-50'
            }`}
          >
            Type guard name
          </button>
        </div>

        {mode === 'list' ? (
          <>
            <div className="relative border-b border-gray-200">
              <svg
                className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none"
                fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M11 19a8 8 0 100-16 8 8 0 000 16z" />
              </svg>
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search guard by name or code…"
                className={`w-full pl-9 pr-3 py-2.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
              />
            </div>
            <div className="max-h-60 overflow-y-auto divide-y divide-gray-100">
              {filtered.length === 0 ? (
                <div className="px-4 py-3 text-sm text-gray-400">
                  {pool.length === 0
                    ? 'No guards in this detachment. Use "Type guard name" to enter a name.'
                    : 'No matching guards.'}
                </div>
              ) : (
                filtered.map((g) => {
                  const checked = g.id === pickedId
                  return (
                    <label
                      key={g.id}
                      // The `<label>` is the real target — the radio inside it is a ~13px
                      // control, and a tap anywhere in the row selects it.
                      className={`flex items-start gap-3 px-4 py-2.5 cursor-pointer transition-colors ${TAP_MD} ${
                        checked ? 'bg-blue-50' : 'hover:bg-gray-50'
                      }`}
                    >
                      {/* tap-ok: the wrapping <label> above carries TAP_MD — a tap anywhere in the 44px row selects this radio */}
                      <input
                        type="radio"
                        name={`${guardIdName}_choice`}
                        checked={checked}
                        onChange={() => pickFromList(g)}
                        className="mt-0.5 text-blue-600"
                      />
                      <div className="flex-1 min-w-0">
                        <p className={`text-sm leading-tight ${checked ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
                          {g.full_name}
                        </p>
                        {g.guard_code && (
                          <p className="text-xs text-gray-500 mt-0.5">{g.guard_code}</p>
                        )}
                      </div>
                    </label>
                  )
                })
              )}
            </div>
          </>
        ) : (
          <div className="p-3">
            <input
              type="text"
              value={freeText}
              onChange={(e) => {
                setFreeText(e.target.value)
                onPick?.({ id: null, name: e.target.value.trim() })
              }}
              placeholder="Enter guard's full name"
              className={`w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
              required={required}
            />
            <p className="text-xs text-gray-500 mt-2">
              Use this when the guard is not on the detachment list (e.g. relief guard, new posting).
            </p>
          </div>
        )}
      </div>
      {submittedName && (
        <p className="text-xs text-gray-500 mt-1">
          Selected:{' '}
          <span className="font-medium text-gray-700">{submittedName}</span>
          {mode === 'free' && <span className="text-amber-600 ml-1">(free text)</span>}
        </p>
      )}
    </div>
  )
}
