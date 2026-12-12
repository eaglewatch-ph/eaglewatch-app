'use client'

import { useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import { addGuardToDmc, addFreeTextGuardToDmc } from '@/lib/dmc-add-guard'
import { lookupUnaddableGuards, type UnaddableGuard } from '@/lib/dmc/lookup-out-guards'
import type { DmcPoolGuard } from '@/lib/dmc/guard-pool'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  detachmentId: string
  detachmentName: string
  periodStart: string
  periodEnd: string
  clientGuardPool: DmcPoolGuard[]
  existingGuardIds: string[]
  /** Pure close — Cancel / X. Never refreshes. */
  onClose: () => void
  /** Server data changed (a guard was added, or a free-text add's outcome is uncertain) — parent refreshes. */
  onChanged: () => void
  /** One-line message for the parent to show after the modal closes (e.g. a free-text name that was already on the DMC). */
  onNotice?: (message: string) => void
}

const ADD_FAILED = 'Add failed. The roster was refreshed — check it, then try again.'

/** Debounce before asking the server why a search came back empty. */
const LOOKUP_DEBOUNCE_MS = 300

export default function AddGuardToDmcModal({
  detachmentId,
  detachmentName,
  periodStart,
  periodEnd,
  clientGuardPool,
  existingGuardIds,
  onClose,
  onChanged,
  onNotice,
}: Props) {
  const [mode, setMode] = useState<'existing' | 'custom'>('existing')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [customName, setCustomName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  // Keep Tab / Shift+Tab inside the modal; focus returns to the opener on close.
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)

  // Lazily-fetched explanations for guards the pool deliberately omits.
  const [unaddable, setUnaddable] = useState<UnaddableGuard[]>([])
  const [lookingUp, setLookingUp] = useState(false)

  const excluded = useMemo(() => new Set(existingGuardIds), [existingGuardIds])

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    return clientGuardPool
      .filter((g) => !excluded.has(g.id))
      .filter((g) => {
        if (!q) return true
        return (
          g.fullName.toLowerCase().includes(q)
          || (g.guardCode ?? '').toLowerCase().includes(q)
          || (g.detachmentName ?? '').toLowerCase().includes(q)
        )
      })
      .slice(0, 100)
  }, [clientGuardPool, excluded, query])

  // Escape takes the Cancel path (pure close, never refreshes), like CiEmailPreviewDialog.
  // There is deliberately no backdrop-click close: a stray click would discard a typed
  // free-text name.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  // When the pool has nothing for this query, ask the server whether the guard
  // exists but is out for the whole period — that turns a dead-end "No matches"
  // into an actionable reason. Only fires on a real miss, so a search that
  // lands in the pool costs no round-trip at all.
  const trimmedQuery = query.trim()
  const shouldLookUp = mode === 'existing' && candidates.length === 0 && trimmedQuery.length >= 2
  const lookupSeq = useRef(0)

  useEffect(() => {
    if (!shouldLookUp) {
      setUnaddable([])
      setLookingUp(false)
      return
    }
    const seq = ++lookupSeq.current
    setLookingUp(true)
    const timer = setTimeout(async () => {
      try {
        const rows = await lookupUnaddableGuards(trimmedQuery, periodStart, periodEnd)
        // Ignore a response that a newer keystroke has already superseded.
        if (seq !== lookupSeq.current) return
        setUnaddable(rows)
      } catch {
        if (seq === lookupSeq.current) setUnaddable([])
      } finally {
        if (seq === lookupSeq.current) setLookingUp(false)
      }
    }, LOOKUP_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [shouldLookUp, trimmedQuery, periodStart, periodEnd])

  function handleSubmit() {
    setError(null)
    if (mode === 'existing') {
      if (!selected) { setError('Pick a guard first.'); return }
      startTransition(async () => {
        let res: Awaited<ReturnType<typeof addGuardToDmc>>
        try {
          res = await addGuardToDmc(detachmentId, selected, periodStart, periodEnd)
        } catch (e) {
          addBreadcrumbLazy('action.rejected', 'dmc-add-guard:existing')
          // Rejected (network drop / deploy): the write may have landed before the
          // response was lost, so repaint once, show why, and stay open. Signed out: the repaint is a session-less GET to /login (#2066).
          setError(actionFailureText(e, ADD_FAILED))
          if (!isSignedOutRejection(e)) onChanged()
          return
        }
        if (res.error) setError(res.error)
        else { onChanged(); onClose() }
      })
    } else {
      const name = customName.trim()
      if (name.length < 2) { setError('Name must be at least 2 characters.'); return }
      startTransition(async () => {
        let res: Awaited<ReturnType<typeof addFreeTextGuardToDmc>>
        try {
          res = await addFreeTextGuardToDmc({ detachmentId, displayName: name, periodStart, periodEnd })
        } catch (e) {
          addBreadcrumbLazy('action.rejected', 'dmc-add-guard:free-text')
          // Rejected (network drop / deploy): the claim may have committed before the response
          // was lost, so repaint once, show why, and stay open. A retry is idempotent: the RPC
          // answers already_on_dmc rather than adding a second same-name placeholder. Signed out: no repaint (#2066).
          setError(actionFailureText(e, ADD_FAILED))
          if (!isSignedOutRejection(e)) onChanged()
          return
        }
        if (res.error) {
          setError(res.error)
          // The outcome is uncertain (the claim may have committed): repaint so a landed
          // guard shows, but stay open so the SA sees why.
          if (res.partial) onChanged()
        } else {
          // The RPC found this name already on the DMC and added nothing: say so, since the
          // roster looks unchanged. The parent keeps the message after the modal unmounts.
          if (res.alreadyOnDmc) onNotice?.(`${name} is already on this DMC.`)
          onChanged(); onClose()
        }
      })
    }
  }

  return (
    <div
      // tap-ok: full-screen backdrop — an inert overlay (closes via Cancel / X / Escape only), not a discrete tap target
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto"
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} className="bg-white rounded-xl shadow-xl w-full max-w-lg mt-16">
        <div className="px-5 py-4 border-b border-gray-100 flex items-start justify-between">
          <div>
            <h2 id={titleId} className="text-base font-semibold text-gray-900">Add Guard to DMC</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              {detachmentName} · {periodStart} → {periodEnd}
            </p>
          </div>
          <button type="button" onClick={onClose}
            className={`${TAP_MD} text-gray-400 hover:text-gray-600 text-xl leading-none`}>×</button>
        </div>

        <div className="px-5 pt-4 flex gap-1 border-b border-gray-100 pb-3">
          <button
            type="button"
            onClick={() => { setMode('existing'); setError(null) }}
            className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg font-medium transition-colors ${
              mode === 'existing'
                ? 'bg-slate-900 text-white'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            Pick existing guard
          </button>
          <button
            type="button"
            onClick={() => { setMode('custom'); setError(null) }}
            className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg font-medium transition-colors ${
              mode === 'custom'
                ? 'bg-slate-900 text-white'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            Add custom name
          </button>
        </div>

        <div className="p-5 space-y-3">
          {error && (
            <div className="rounded-md bg-red-50 border border-red-200 p-2 text-xs text-red-700">{error}</div>
          )}

          {mode === 'existing' ? (
            <>
              <input type="text" placeholder="Search name, guard code, or detachment…"
                value={query} onChange={(e) => setQuery(e.target.value)}
                className={`${TAP_MD} w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
                autoFocus />

              <div className="border border-gray-200 rounded-md max-h-80 overflow-y-auto divide-y divide-gray-100">
                {candidates.length === 0 ? (
                  <EmptyState
                    poolEmpty={clientGuardPool.length === 0}
                    lookingUp={lookingUp}
                    unaddable={unaddable}
                  />
                ) : candidates.map((g) => (
                  <label key={g.id}
                    className={`${TAP_MD} flex items-center gap-3 px-3 py-2 cursor-pointer hover:bg-gray-50 ${selected === g.id ? 'bg-blue-50' : ''}`}>
                    {/* tap-ok: native radio — the wrapping <label> above carries TAP_MD and forwards the tap */}
                    <input type="radio" name="guard" value={g.id}
                      checked={selected === g.id}
                      onChange={() => setSelected(g.id)}
                      className="h-4 w-4 text-blue-600" />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm text-gray-900 truncate">
                        {g.fullName}
                        {g.guardCode ? <span className="text-xs text-gray-500 ml-2">({g.guardCode})</span> : null}
                      </p>
                      {g.detachmentName && g.detachmentId !== detachmentId && (
                        <p className="text-xs text-gray-500 truncate">From: {g.detachmentName}</p>
                      )}
                      {/* Out, but worked part of this period — addable, with the
                          reason so the SA knows what they're encoding. */}
                      {g.outTag && (
                        <p className="text-xs text-amber-700 truncate">{g.outTag}</p>
                      )}
                    </div>
                  </label>
                ))}
              </div>

              <p className="text-xs text-gray-400">
                Shows guards on duty across all detachments under this client, plus guards who
                were out for only part of this period. Guards already in the DMC are hidden.
              </p>
            </>
          ) : (
            <>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Display name</label>
                <input
                  type="text"
                  placeholder="e.g. Juan Dela Cruz (Agency Relief)"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  className={`${TAP_MD} w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
                  autoFocus
                />
              </div>
              <p className="text-xs text-gray-400">
                Use this for outside-agency reliefs or non-employees. A placeholder entry will be created so you can log hours for this period.
              </p>
            </>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-100 flex justify-end gap-2">
          <button type="button" onClick={onClose}
            className={`${TAP_MD} px-3 py-1.5 text-sm text-gray-600 hover:text-gray-900`}>Cancel</button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={pending || (mode === 'existing' ? !selected : customName.trim().length < 2)}
            className={`${TAP_MD} bg-blue-600 text-white rounded-md px-4 py-1.5 text-sm font-medium hover:bg-blue-700 disabled:opacity-50`}
          >
            {pending ? 'Adding…' : 'Add to DMC'}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * What to show when the pool has no match: either the plain empty message, or
 * — once the lazy lookup resolves — the guards who DO match but are out for
 * the whole period, greyed out and non-selectable with the reason.
 */
function EmptyState({
  poolEmpty,
  lookingUp,
  unaddable,
}: {
  poolEmpty: boolean
  lookingUp: boolean
  unaddable: UnaddableGuard[]
}) {
  if (poolEmpty) {
    return (
      <p className="text-xs text-gray-400 px-3 py-6 text-center">
        No guards found under this client.
      </p>
    )
  }

  if (unaddable.length > 0) {
    return (
      <>
        <p className="text-xs text-gray-500 px-3 py-2 bg-gray-50">
          Not available for this period:
        </p>
        {unaddable.map((g) => (
          <div
            key={g.id}
            aria-disabled="true"
            className="flex items-center gap-3 px-3 py-2 bg-gray-50/60 cursor-not-allowed"
          >
            {/* tap-ok: disabled decorative radio — aria-hidden and tabIndex={-1}, not reachable by anyone */}
            <input type="radio" disabled aria-hidden="true" tabIndex={-1}
              className="h-4 w-4 opacity-40" />
            <div className="flex-1 min-w-0">
              <p className="text-sm text-gray-400 truncate">
                {g.fullName}
                {g.guardCode ? <span className="text-xs text-gray-400 ml-2">({g.guardCode})</span> : null}
              </p>
              <p className="text-xs text-gray-400 truncate">
                {g.reason}
                {g.detachmentName ? ` · ${g.detachmentName}` : ''}
              </p>
            </div>
          </div>
        ))}
        <p className="text-xs text-gray-400 px-3 py-2">
          These guards were out for the whole period, so there are no hours to encode.
        </p>
      </>
    )
  }

  return (
    <p className="text-xs text-gray-400 px-3 py-6 text-center">
      {lookingUp ? 'Checking…' : 'No matches.'}
    </p>
  )
}
