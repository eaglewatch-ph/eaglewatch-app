'use client'
import { useEffect, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { linkDetachmentToStore, undoLink, bulkConfirmHighConfidence, bulkUndoLinks } from '../reconcile/actions'
import type { ImportMatch, ImportMatches } from './actions'

const RECON_HREF = '/dashboard/reports/securityassistant/mcdonalds/stores/reconcile'

type DisplayMatch = ImportMatch & { also: ImportMatch[] }

// FOLD-IN #3 — collapse matches that point at the same store: keep the
// highest-score detachment as primary, the rest become "also matched".
function dedupeByStore(high: ImportMatch[]): DisplayMatch[] {
  const byStore = new Map<string, ImportMatch[]>()
  for (const m of high) {
    const arr = byStore.get(m.store.id) ?? []
    arr.push(m)
    byStore.set(m.store.id, arr)
  }
  const out: DisplayMatch[] = []
  for (const arr of byStore.values()) {
    arr.sort((a, b) => b.score - a.score)
    out.push({ ...arr[0], also: arr.slice(1) })
  }
  return out.sort((a, b) => b.score - a.score)
}

export default function DoneReconcilePanel({ matches, canEdit = false }: {
  matches: ImportMatches
  /** Classification write axis for 'reports-sa', computed server-side and
   *  threaded down — never re-derived here. Defaults to false so an
   *  unthreaded caller fails closed. */
  canEdit?: boolean
}) {
  const [rows, setRows] = useState<DisplayMatch[]>(() => dedupeByStore(matches.high))
  const [activeIdx, setActiveIdx] = useState(0)
  const [toast, setToast] = useState<{ msg: string; undo?: () => void; sticky?: true } | null>(null)
  const [pending, start] = useTransition()

  // Clamp cursor after a row is confirmed/dropped so the ring doesn't vanish.
  useEffect(() => { setActiveIdx((i) => Math.min(i, Math.max(0, rows.length - 1))) }, [rows.length])

  // Auto-dismiss informational toasts (link / error). Undo toasts stay until
  // acted on or dismissed — keep the action reversible; a `sticky` one (a link kept but unchecked) stays until dismissed too.
  useEffect(() => {
    if (!toast || toast.undo || toast.sticky) return
    const t = setTimeout(() => setToast(null), 5000)
    return () => clearTimeout(t)
  }, [toast])

  const primaries = useMemo(() => rows.map((r) => ({ detachmentId: r.detachment.id, storeId: r.store.id })), [rows])

  function dropStore(storeId: string) { setRows((all) => all.filter((r) => r.store.id !== storeId)) }
  function restore(row: DisplayMatch) {
    setRows((all) => [row, ...all].sort((a, b) => b.score - a.score))
  }

  // target = the pair to link; restoreRow = the FULL DisplayMatch to put back on Undo.
  // For .also candidates, target is the sibling ImportMatch but restoreRow is the
  // original primary row (primary + all its also-entries) so Undo fully reverses.
  function confirmOne(target: ImportMatch, restoreRow: DisplayMatch) {
    start(async () => {
      const res = await linkDetachmentToStore({ detachmentId: target.detachment.id, storeId: target.store.id, expectUnclassified: false })
      if ('error' in res) {
        // The link is committed but its closing-date recheck could not finish: it is no longer a pending match, so drop the row (no Undo) and keep the notice until dismissed.
        if ('linkKept' in res && res.linkKept) { dropStore(target.store.id); setToast({ msg: res.error, sticky: true }) } else setToast({ msg: res.error })
        return
      }
      dropStore(target.store.id)
      setToast({
        msg: `Linked ${target.detachment.name} → ${target.store.store_name}`,
        undo: () => start(async () => {
          const u = await undoLink({ detachmentId: target.detachment.id, storeId: target.store.id })
          if ('error' in u) { setToast({ msg: u.error }); return }
          restore(restoreRow); setToast(null)
        }),
      })
    })
  }

  function confirmAll() {
    if (primaries.length === 0) return
    const snapshot = rows
    start(async () => {
      const res = await bulkConfirmHighConfidence({ pairs: primaries, expectUnclassified: false })
      if ('error' in res) { setToast({ msg: res.error }); return }
      const linkedIds = new Set(res.data.linkedPairs.map((p) => p.detachmentId))
      setRows((all) => all.filter((r) => !linkedIds.has(r.detachment.id)))
      const pairs = res.data.linkedPairs
      setToast({
        msg: `Linked ${res.data.linked}; skipped ${res.data.skipped.length}.`,
        undo: pairs.length ? () => start(async () => {
          // ONE action undoes every pair (#2047). Each undo is bound to its own pair, so a link another editor changed is refused for
          // that pair only and left alone: restore only the rows that really were undone, and say how many were not.
          const u = await bulkUndoLinks({ pairs })
          if ('error' in u) { setToast({ msg: u.error }); return }
          const undone = new Set(u.data.results.filter((r) => r.ok).map((r) => r.detachmentId))
          const firstError = u.data.results.find((r) => !r.ok)?.error ?? null
          if (undone.size > 0) {
            setRows((cur) => {
              const have = new Set(cur.map((r) => r.detachment.id))
              return snapshot.filter((r) => have.has(r.detachment.id) || undone.has(r.detachment.id))
            })
          }
          if (firstError === null) { setToast(null); return }
          setToast({ msg: `Undid ${undone.size} of ${pairs.length}; ${pairs.length - undone.size} could not be undone. ${firstError}` })
        }) : undefined,
      })
    })
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (rows.length === 0) return
    if (e.key === 'j') { e.preventDefault(); setActiveIdx((i) => Math.min(i + 1, rows.length - 1)) }
    else if (e.key === 'k') { e.preventDefault(); setActiveIdx((i) => Math.max(i - 1, 0)) }
    else if (e.key === 'Enter' && canEdit) { const r = rows[Math.min(activeIdx, rows.length - 1)]; if (r) { confirmOne(r, r); e.preventDefault() } }
  }

  if (matches.high.length === 0 && matches.medium.length === 0) return null

  return (
    <div className="rounded-md border border-blue-200 bg-blue-50/40 p-4 space-y-3" tabIndex={0}
      onKeyDown={onKeyDown} role="region" aria-label="Inline reconcile">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-blue-900">
          {rows.length} high-confidence match{rows.length === 1 ? '' : 'es'} ready to link
        </h3>
        <div className="flex items-center gap-3">
          {canEdit && rows.length > 0 && (
            <button type="button" onClick={confirmAll} disabled={pending}
              className="rounded-md bg-green-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-40">
              Confirm all {rows.length}
            </button>
          )}
          <Link href={RECON_HREF} className="text-sm text-blue-700 hover:underline">Open full Reconcile</Link>
        </div>
      </div>
      <span className="hidden md:block text-xs text-gray-400">j/k to move · Enter confirms the active row</span>

      <div className="space-y-2">
        {rows.length === 0 && <p className="text-sm text-gray-500">All high-confidence matches handled. 🎉</p>}
        {rows.map((row, i) => (
          <div key={row.store.id}
            onMouseEnter={() => setActiveIdx(i)}
            className={`rounded-md border bg-white p-3 ${i === activeIdx ? 'border-blue-400 ring-1 ring-blue-200' : 'border-gray-200'}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 text-sm">
                <span className="font-medium text-gray-900">{row.detachment.name}</span>
                <span className="mx-1.5 text-gray-400" aria-hidden>→</span>
                <span className="text-gray-800">{row.store.store_name}</span>
                <span className="ml-2 font-mono text-xs text-gray-500">{row.store.store_code}</span>
                <span className="ml-2 rounded border border-green-200 bg-green-50 px-1.5 py-0.5 text-[10px] font-medium text-green-700">{row.score}</span>
                {row.saName && <span className="ml-2 text-xs text-gray-500">· SA: {row.saName}</span>}
              </div>
              {canEdit && (
                <button type="button" onClick={() => confirmOne(row, row)} disabled={pending}
                  aria-label={`Confirm ${row.detachment.name} → ${row.store.store_name}`}
                  className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40">
                  Confirm
                </button>
              )}
            </div>
            {row.also.length > 0 && (
              <details className="mt-2 text-xs text-gray-600">
                <summary className="cursor-pointer text-gray-500">also matched: {row.also.length}</summary>
                <div className="mt-1 space-y-1">
                  {row.also.map((a) => (
                    <div key={a.detachment.id} className="flex items-center justify-between gap-2">
                      <span>{a.detachment.name} <span className="text-gray-400">({a.score})</span></span>
                      {canEdit && (
                        <button type="button" disabled={pending}
                          onClick={() => confirmOne(a, row)}
                          aria-label={`Confirm ${a.detachment.name} for ${row.store.store_name}`}
                          className="rounded border border-gray-300 px-1.5 py-0.5 text-[11px] hover:bg-gray-50 disabled:opacity-40">Confirm this one</button>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
        ))}
      </div>

      {/* FOLD-IN #5 — medium band, read-only */}
      {matches.medium.length > 0 && (
        <details className="rounded-md border border-amber-200 bg-amber-50/40 px-3 py-2 text-sm">
          <summary className="cursor-pointer font-medium text-amber-800">Also worth reviewing ({matches.medium.length})</summary>
          <div className="mt-2 space-y-1">
            {matches.medium.map((m) => (
              <div key={m.detachment.id} className="flex flex-wrap items-center gap-2 text-xs text-gray-700">
                <span className="font-medium text-gray-900">{m.detachment.name}</span>
                <span className="text-gray-400" aria-hidden>→</span>
                <span>{m.store.store_name}</span>
                <span className="font-mono text-gray-500">{m.store.store_code}</span>
                <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">{m.score}</span>
                {m.saName && <span className="text-gray-500">· SA: {m.saName}</span>}
              </div>
            ))}
            <Link href={RECON_HREF} className="mt-1 inline-block text-blue-700 hover:underline">Review these in Reconcile →</Link>
          </div>
        </details>
      )}

      {toast && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 rounded-lg bg-gray-900 px-4 py-2 text-sm text-white shadow-lg">
          <span>{toast.msg}</span>
          {canEdit && toast.undo && <button onClick={toast.undo} disabled={pending} className="font-semibold text-blue-300 hover:text-blue-200 disabled:opacity-40">Undo</button>}
          <button onClick={() => setToast(null)} aria-label="Dismiss" className="text-gray-400 hover:text-white">✕</button>
        </div>
      )}
    </div>
  )
}
