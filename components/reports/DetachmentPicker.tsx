'use client'

import { useEffect, useMemo, useState } from 'react'
import { idbGetAll } from '@/lib/offline/idb'
import { useOnlineStatus } from '@/lib/offline/use-online-status'
import { choosePickerPool } from '@/lib/offline/offline-hydration'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'

export interface DetachmentOption {
  id: string
  name: string
  city?: string | null
  area?: string | null
  /** Site coordinates, when the caller selected them. Used by the guard
   *  sound-off form to warn that the picked store is far from the guard's GPS.
   *  Optional — the IDB offline cache carries no coordinates. */
  latitude?: number | null
  longitude?: number | null
}

interface Props {
  detachments: DetachmentOption[]
  /** Form field name. The selected detachment id is submitted under this name. */
  name: string
  /** Initial selection (uuid). */
  defaultId?: string | null
  /** Render as required — disables submit when empty (handled by caller). */
  required?: boolean
  /** Optional label prefix; defaults to "Detachment". */
  label?: string
  /** Show / hide the picker (lets parent toggle visibility while keeping state). */
  hidden?: boolean
  /** Notify parent when selection changes (for disabled-submit logic). */
  onChange?: (id: string) => void
  /** Notify parent with the fully-resolved selected option (or null). Resolves
   *  from the live pool — the IDB cache when offline — so a queued item can be
   *  labelled with the detachment name even for an offline-only selection. */
  onSelectedChange?: (option: DetachmentOption | null) => void
  /** This picker's baked prop is filtered to one client (e.g. only / excluding a
   *  client). Keep that client-correct prop offline instead of preferring the
   *  full cross-client IDB roster. */
  clientScoped?: boolean
  /** Ids the caller has already hoisted to the top of `detachments` as the
   *  user's recent posts. Purely presentational: labels those rows "Recent" and
   *  rules a header under them, so a relevance-ordered list doesn't read as an
   *  arbitrarily shuffled alphabetical one. Headers are suppressed while
   *  searching (the result set is no longer in that order). Omit for the
   *  plain alphabetical behaviour every other caller has. */
  recentIds?: string[]
  /** One option listed first whatever the pool is (server prop or offline
   *  cache), for a store neither carries: a closed store the guard may still
   *  end a duty at. */
  pinned?: DetachmentOption | null
  /** Optional controlled selection. When provided, the parent may steer the
   *  choice — the guard sound-off form's "switch to the nearest store" action
   *  uses it to correct a wrong pick in one tap. Pair with `onChange` so the
   *  parent tracks the user's own picks too. Omit to keep the uncontrolled
   *  internal-state behaviour every other caller relies on. */
  selectedId?: string
}

export default function DetachmentPicker({
  detachments,
  name,
  defaultId,
  required,
  label = 'Detachment',
  hidden,
  onChange,
  onSelectedChange,
  clientScoped,
  recentIds,
  pinned,
  selectedId,
}: Props) {
  const [value, setValue] = useState<string>(defaultId ?? '')
  const [search, setSearch] = useState('')

  // Controlled mode: follow the parent's selection. A no-op in the common
  // (uncontrolled) case where `selectedId` is undefined, and self-terminating
  // when the parent is just echoing back what `pick()` already told it.
  useEffect(() => {
    if (selectedId !== undefined && selectedId !== value) setValue(selectedId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  // Offline-aware roster source. Load the IDB detachment cache (seeded by
  // PickerCacheSeeder while online) whenever the server prop is empty OR we're
  // offline, then prefer it over a stale baked prop when offline.
  // Note: useOnlineStatus() defaults to `true` on the SSR/first render and
  // corrects from navigator.onLine on mount — so the first render always shows
  // the server prop, which is the correct fallback until the async IDB read
  // lands (choosePickerPool returns `prop` while `cached` is still empty).
  const online = useOnlineStatus()
  const [cached, setCached] = useState<DetachmentOption[]>([])
  useEffect(() => {
    // Client-scoped pickers must NEVER load the full cross-client IDB roster:
    // their baked prop is already filtered to one client, and the IDB store has
    // no client scoping. If that prop is empty (the client genuinely has no such
    // detachment) an empty picker is the correct, safe result — showing the full
    // roster would be cross-client contamination.
    if (clientScoped) return
    if (detachments.length > 0 && online) return
    let alive = true
    idbGetAll<{
      id: string
      name: string
      city: string | null
      area: string | null
      latitude?: number | null
      longitude?: number | null
    }>('detachments').then((rows) => {
      if (alive)
        setCached(
          rows.map((r) => ({
            id: r.id,
            name: r.name,
            city: r.city,
            area: r.area,
            // Carried through so the sound-off GPS warning still fires offline.
            // A cache seeded before this shipped has no coordinates; the
            // distance helper treats undefined as "can't tell" and stays quiet
            // until the next reseed.
            latitude: r.latitude ?? null,
            longitude: r.longitude ?? null,
          })),
        )
    })
    return () => {
      alive = false
    }
  }, [detachments.length, online, clientScoped])
  const base = choosePickerPool(detachments, cached, online || !!clientScoped)
  const pool = useMemo(
    () => (pinned ? [pinned, ...base.filter((d) => d.id !== pinned.id)] : base),
    [pinned, base],
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return pool
    return pool.filter(
      (d) =>
        d.name.toLowerCase().includes(q) ||
        (d.city ?? '').toLowerCase().includes(q) ||
        (d.area ?? '').toLowerCase().includes(q),
    )
  }, [search, pool])

  const selected = pool.find((d) => d.id === value)

  // Group headers only make sense while the list is in the caller's
  // relevance order — a search reorders nothing but filters everything, so a
  // "Recent posts" header could end up over a store that isn't recent.
  const recentSet = useMemo(() => new Set(recentIds ?? []), [recentIds])
  const showGroups = recentSet.size > 0 && search.trim() === ''

  useEffect(() => {
    onSelectedChange?.(selected ?? null)
    // selected is derived from value + pool; re-run when either changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, selected?.id])

  function pick(id: string) {
    setValue(id)
    onChange?.(id)
  }

  if (hidden) {
    // Keep the hidden input out of the DOM when hidden so the form
    // submission doesn't carry a stale value.
    return null
  }

  return (
    <div>
      <label className="block text-sm font-medium text-gray-700 mb-1">
        {label} {required && <span className="text-red-500">*</span>}
      </label>

      <input type="hidden" name={name} value={value} required={required} />

      <div className="border border-gray-300 rounded-xl overflow-hidden">
        {/* Search box */}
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
            placeholder="Type to search detachment…"
            className={`w-full pl-9 pr-11 py-2.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              // The input's right padding was widened to `pr-11` to make room:
              // a 44px clear button sitting over the text is worse than a short
              // one, so the field gives up the space rather than the button
              // stealing it.
              className={`absolute right-0 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-gray-600 ${TAP_ICON_MD}`}
              aria-label="Clear search"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>

        <div className="max-h-60 overflow-y-auto divide-y divide-gray-100">
          {filtered.length === 0 ? (
            <p className="px-4 py-3 text-sm text-gray-400">No matching detachments.</p>
          ) : (
            filtered.map((d, i) => {
              const checked = d.id === value
              const isRecent = recentSet.has(d.id)
              // First row overall opens "Recent posts"; the first row that
              // isn't recent opens "All detachments".
              const header = !showGroups
                ? null
                : i === 0
                  ? 'Recent posts'
                  : isRecent || !recentSet.has(filtered[i - 1].id)
                    ? null
                    : 'All detachments'
              return (
                <div key={d.id}>
                {header && (
                  <p className="px-4 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400 bg-gray-50">
                    {header}
                  </p>
                )}
                <label
                  // The `<label>` is the real target — the radio inside it is a
                  // ~13px control, and a tap anywhere in the row selects it.
                  className={`flex items-start gap-3 px-4 py-2.5 cursor-pointer transition-colors ${TAP_MD} ${
                    checked ? 'bg-blue-50' : 'hover:bg-gray-50'
                  }`}
                >
                  {/* tap-ok: the wrapping <label> above carries TAP_MD — a tap anywhere in the 44px row selects this radio */}
                  <input
                    type="radio"
                    name={`${name}_choice`}
                    checked={checked}
                    onChange={() => pick(d.id)}
                    className="mt-0.5 text-blue-600"
                  />
                  <div className="flex-1 min-w-0">
                    <p className={`text-sm leading-tight ${checked ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
                      {d.name}
                      {isRecent && (
                        <span className="ml-1.5 align-middle inline-flex items-center rounded-full border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                          Recent
                        </span>
                      )}
                    </p>
                    {(d.city || d.area) && (
                      <p className="text-xs text-gray-500 mt-0.5 truncate">
                        {[d.city, d.area].filter(Boolean).join(' · ')}
                      </p>
                    )}
                  </div>
                  {checked && (
                    <svg className="w-4 h-4 text-blue-600 flex-shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                  )}
                </label>
                </div>
              )
            })
          )}
        </div>
      </div>
      {selected && (
        <p className="text-xs text-gray-500 mt-1">
          Selected: <span className="font-medium text-gray-700">{selected.name}</span>
        </p>
      )}
    </div>
  )
}
