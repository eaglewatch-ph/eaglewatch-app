'use client'

// components/admin/queue-page/SavedViews.tsx
//
// Server-backed saved filter views for the queue pages. Captures the current
// filter URL params (search / type / detachment / date / sort — NOT
// pagination) under a name, stored server-side per page_key. Views are
// Personal (yours) or Shared (visible to every admin on the page). A team
// default (set by super_admin / department_manager) and a per-user personal
// default auto-apply on a clean page open (handled server-side in page.tsx).
//
// Tap targets: `TAP_MD` / `TAP_ICON_MD`, same reasoning as its toolbar
// neighbour ColumnControls. The saved-view rows GROW rather than take a
// `TAP_SLOP_*` hit area: the ●/★/✕ buttons sit ~20px apart, so three 44px
// slops would overlap each other and a thumb aimed at ● would land in ★'s
// overlay — the adjacent-tap regression the slop constants warn about. The
// name button is `flex-1 truncate`, so the width the icons take back comes out
// of the truncation, not out of the layout.

import { useCallback, useEffect, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { captureFilters } from '@/lib/queue-views/filter-params'
import {
  listSavedViews, createSavedView, deleteSavedView,
  setTeamDefault, setPersonalDefault,
} from '@/lib/queue-views/saved-views-actions'
import type { SavedView, SavedViewsPayload } from '@/lib/queue-views/types'

export default function SavedViews({ storageKey, onApplyHref }: {
  storageKey: string
  /** Optional consumer hook for applying a view WITHOUT a server round-trip.
   *  Return true if the consumer handled the href itself (e.g. by writing it
   *  with the History API because all its filters are client-applied); return
   *  false to fall through to the normal navigation. Same opt-in shape as the
   *  shell's onPageNavigate / onClearFilters. */
  onApplyHref?: (href: string) => boolean
}) {
  const { readParams, writeParams, hrefWith } = useUrlParams()

  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  const [loaded, setLoaded] = useState(false)
  const [data, setData] = useState<SavedViewsPayload | null>(null)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'personal' | 'shared'>('personal')
  const [busy, startBusy] = useTransition()
  // The view awaiting delete confirmation. The dialog is rendered OUTSIDE the
  // popover (it portals to <body>, so a mousedown inside it would otherwise
  // trip the popover's outside-click close and unmount it mid-confirm).
  const [pendingDelete, setPendingDelete] = useState<SavedView | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  const currentFilters = captureFilters(readParams())
  const hasActiveFilters = currentFilters.length > 0

  const refresh = useCallback(() => {
    listSavedViews(storageKey)
      .then((d) => { setData(d); setLoaded(true) })
      .catch(() => { setData(null); setLoaded(true) })
  }, [storageKey])

  // Lazy-load the first time the popover opens.
  useEffect(() => {
    if (open && !loaded) refresh()
  }, [open, loaded, refresh])

  useEffect(() => {
    if (!open) return
    function onDoc(e: MouseEvent) { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey) }
  }, [open])

  useEffect(() => { if (!open) setCopied(false) }, [open])

  const allViews: SavedView[] = data ? [...data.personal, ...data.shared] : []
  const activeViewId = allViews.find((v) => v.query === currentFilters)?.id ?? null
  const count = allViews.length

  function applyView(v: SavedView) {
    // `?view=none` on an empty query is the "show everything" sentinel that
    // stops the server-side default-view redirect from re-applying a default.
    const query = v.query || 'view=none'
    // A view REPLACES the current filters rather than merging into them.
    const replaceAll = (sp: URLSearchParams) => {
      for (const k of [...sp.keys()]) sp.delete(k)
      for (const [k, val] of new URLSearchParams(query)) sp.append(k, val)
    }
    // Consumers whose filters are all client-applied can adopt the href
    // shallowly and skip the round-trip entirely (Refreshers does this).
    // hrefWith builds it from the same pending-aware query writeParams would.
    if (onApplyHref?.(hrefWith(replaceAll))) { setOpen(false); return }
    writeParams(replaceAll, { push: true })
    setOpen(false)
  }
  function saveCurrent() {
    const trimmed = name.trim()
    if (!trimmed || !hasActiveFilters) return
    startBusy(async () => {
      const res = await createSavedView({ pageKey: storageKey, name: trimmed, query: currentFilters, scope })
      if ('error' in res) { toast.error(res.error); return }
      setName('')
      refresh()
    })
  }
  function remove(v: SavedView) { setPendingDelete(v) }
  function confirmRemove() {
    const v = pendingDelete
    if (!v) return
    startBusy(async () => {
      const res = await deleteSavedView(v.id)
      setPendingDelete(null)
      if ('error' in res) { toast.error(res.error); return }
      refresh()
    })
  }
  function togglePersonalDefault(v: SavedView) {
    const isDefault = data?.personalDefaultId === v.id
    startBusy(async () => {
      const res = await setPersonalDefault({ pageKey: storageKey, viewId: isDefault ? null : v.id })
      if ('error' in res) { toast.error(res.error); return }
      refresh()
    })
  }
  function toggleTeamDefault(v: SavedView) {
    const isDefault = data?.teamDefaultId === v.id
    startBusy(async () => {
      const res = await setTeamDefault({ pageKey: storageKey, viewId: isDefault ? null : v.id })
      if ('error' in res) { toast.error(res.error); return }
      refresh()
    })
  }

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD}`}
        title="Saved filter views"
      >
        <span aria-hidden="true">★</span>
        Views{count > 0 ? ` (${count})` : ''}
      </button>

      {open && (
        <div className="absolute right-0 z-30 mt-1 w-72 rounded-md border border-gray-200 bg-white p-2 shadow-lg">
          {!loaded ? (
            <p className="px-2 py-3 text-xs text-gray-400">Loading…</p>
          ) : (
            <>
              <Section
                label="My views"
                views={data?.personal ?? []}
                activeViewId={activeViewId}
                personalDefaultId={data?.personalDefaultId ?? null}
                teamDefaultId={data?.teamDefaultId ?? null}
                canManageShared={false}
                canDelete={() => true}
                onApply={applyView}
                onRemove={remove}
                onTogglePersonalDefault={togglePersonalDefault}
                onToggleTeamDefault={toggleTeamDefault}
                emptyText="No personal views yet."
              />
              <Section
                label="Shared views"
                views={data?.shared ?? []}
                activeViewId={activeViewId}
                personalDefaultId={data?.personalDefaultId ?? null}
                teamDefaultId={data?.teamDefaultId ?? null}
                canManageShared={!!data?.canManageShared}
                canDelete={() => !!data?.canManageShared}
                onApply={applyView}
                onRemove={remove}
                onTogglePersonalDefault={togglePersonalDefault}
                onToggleTeamDefault={toggleTeamDefault}
                emptyText="No shared views yet."
              />

              <div className="mt-1 border-t border-gray-100 pt-2">
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') saveCurrent() }}
                  placeholder={hasActiveFilters ? 'Name this view…' : 'Apply a filter first'}
                  disabled={!hasActiveFilters || busy}
                  className={`w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm disabled:bg-gray-50 disabled:text-gray-400 ${TAP_MD}`}
                />
                <div className="mt-1 flex rounded-md border border-gray-200 p-0.5 text-xs">
                  {(['personal', 'shared'] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setScope(s)}
                      className={`flex-1 rounded px-2 py-1 font-medium capitalize ${TAP_MD} ${scope === s ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={saveCurrent}
                  disabled={!hasActiveFilters || !name.trim() || busy}
                  className={`mt-1 inline-flex w-full items-center justify-center rounded bg-blue-600 px-2 py-1 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 ${TAP_MD}`}
                >
                  Save current filters
                </button>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(window.location.href).then(() => {
                      setCopied(true); flashTimer.after(() => setCopied(false), 2000)
                    }).catch(() => {})
                  }}
                  className={`mt-1 inline-flex w-full items-center justify-center rounded border border-gray-300 px-2 py-1 text-sm text-gray-700 hover:bg-gray-50 ${TAP_MD}`}
                >
                  {copied ? '✓ Link copied' : 'Copy link to this view'}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <ConfirmActionDialog
        open={pendingDelete !== null}
        onOpenChange={(o) => { if (!o) setPendingDelete(null) }}
        title={`Delete the "${pendingDelete?.name ?? ''}" view?`}
        description="This removes the saved view. It can't be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={busy}
        onConfirm={confirmRemove}
      />
    </div>
  )
}

function Section(props: {
  label: string
  views: SavedView[]
  activeViewId: string | null
  personalDefaultId: string | null
  teamDefaultId: string | null
  canManageShared: boolean
  canDelete: (v: SavedView) => boolean
  onApply: (v: SavedView) => void
  onRemove: (v: SavedView) => void
  onTogglePersonalDefault: (v: SavedView) => void
  onToggleTeamDefault: (v: SavedView) => void
  emptyText: string
}) {
  const { label, views, activeViewId, personalDefaultId, teamDefaultId, canManageShared, canDelete } = props
  const isShared = label === 'Shared views'
  return (
    <div className="mb-1">
      <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400">{label}</div>
      {views.length === 0 ? (
        <p className="px-2 py-1 text-xs text-gray-400">{props.emptyText}</p>
      ) : (
        <div className="max-h-52 overflow-y-auto">
          {views.map((v) => {
            const isPersonalDefault = personalDefaultId === v.id
            const isTeamDefault = teamDefaultId === v.id
            return (
              <div key={v.id} className={`flex items-center gap-1 rounded px-1 ${v.id === activeViewId ? 'bg-blue-50' : ''}`}>
                <button
                  type="button"
                  onClick={() => props.onApply(v)}
                  className={`flex-1 truncate px-1 py-1.5 text-left text-sm text-blue-700 hover:underline ${TAP_MD}`}
                  title={`Apply "${v.name}"`}
                >
                  {v.id === activeViewId ? '● ' : ''}{v.name}
                  {isTeamDefault && <span className="ml-1 text-[10px] font-semibold text-amber-600">★ Team</span>}
                </button>
                <button
                  type="button"
                  onClick={() => props.onTogglePersonalDefault(v)}
                  aria-label={isPersonalDefault ? `Unset default ${v.name}` : `Set ${v.name} as my default`}
                  title={isPersonalDefault ? 'Your default' : 'Set as my default'}
                  className={`inline-flex shrink-0 items-center justify-center px-1 ${TAP_ICON_MD} ${isPersonalDefault ? 'text-blue-600' : 'text-gray-300 hover:text-gray-500'}`}
                >
                  ●
                </button>
                {isShared && canManageShared && (
                  <button
                    type="button"
                    onClick={() => props.onToggleTeamDefault(v)}
                    aria-label={isTeamDefault ? `Unset team default ${v.name}` : `Set ${v.name} as team default`}
                    title={isTeamDefault ? 'Team default — click to unset' : 'Set as team default'}
                    className={`inline-flex shrink-0 items-center justify-center px-1 ${TAP_ICON_MD} ${isTeamDefault ? 'text-amber-500' : 'text-gray-300 hover:text-amber-500'}`}
                  >
                    ★
                  </button>
                )}
                {canDelete(v) && (
                  <button
                    type="button"
                    onClick={() => props.onRemove(v)}
                    aria-label={`Delete view ${v.name}`}
                    className={`inline-flex shrink-0 items-center justify-center px-1.5 text-gray-400 hover:text-red-600 ${TAP_ICON_MD}`}
                  >
                    ✕
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
