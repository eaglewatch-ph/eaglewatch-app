'use client'

import { useState, useEffect, useRef, useTransition } from 'react'
import { toast } from 'sonner'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { bulkResolveDrift, undoBulkResolveDrift, undoMatchIdofHours, type UndoWindowItem, type UndoIdofItem } from './bulk-drift-actions'
import { fmtHrs, addHoursToTime, toShownLine, type DriftingStore } from './duty-utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useToday } from '@/lib/datetime/today-context'
import { Input } from '@/components/ui/input'

function keyOf(s: DriftingStore): string { return `${s.detachmentId}:${s.shift}` }

// Toast shown when an Undo call rejects (network drop / deploy): some shifts may already be restored.
// The "list has been refreshed" sentence is added only when the probed refresh actually ran.
const UNDO_CONNECTION_ERROR = 'Undo failed — check your connection and try again. Some shifts may already be restored.'
const REFRESHED_SENTENCE = ' The list has been refreshed.'
const RESOLVE_CONNECTION_ERROR = 'Resolve failed — check your connection and try again. Some shifts may already be updated.'

/** Yellow banner shown above the Manpower tables when an admin has drifting
 *  store-shifts to reconcile. Opens the bulk modal. */
export function BulkResolveDriftBanner({ stores, clientLabel }: { stores: DriftingStore[]; clientLabel: string }) {
  const [open, setOpen] = useState(false)
  if (stores.length === 0) return null
  return (
    <>
      <div className="flex items-center justify-between gap-3 rounded-lg border border-yellow-300 bg-yellow-50 px-4 py-3">
        <div className="text-sm text-yellow-900">
          <b>{stores.length}</b> shift{stores.length === 1 ? '' : 's'} have a duty window that disagrees with the signed IDOF.
        </div>
        <button type="button" onClick={() => setOpen(true)}
          className={cn(TAP_MD, 'shrink-0 text-sm font-medium bg-yellow-600 text-white rounded-lg px-3 py-1.5 hover:bg-yellow-700')}>
          Resolve all drift
        </button>
      </div>
      {open && <BulkResolveDriftModal stores={stores} clientLabel={clientLabel} onClose={() => setOpen(false)} />}
    </>
  )
}

function BulkResolveDriftModal({ stores, clientLabel, onClose }: {
  stores: DriftingStore[]; clientLabel: string; onClose: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef) // modal only mounts while open → always active
  // Default to the non-destructive direction (reshape windows; leave signed IDOFs untouched).
  const [direction, setDirection] = useState<'idof' | 'window'>('window')
  const [checked, setChecked] = useState<Record<string, boolean>>(
    () => Object.fromEntries(stores.map((s) => [keyOf(s), true])),
  )
  const [reason, setReason] = useState('')
  const [fromDate, setFromDate] = useState('') // one date for the whole run, no default
  const today = useToday()
  const [isPending, startTransition] = useTransition()
  const [result, setResult] = useState<{ updated: number; failed: number; error?: string; reasons?: string[] } | null>(null)

  // Escape-to-close + body-scroll lock — matches the app's bulk-modal pattern
  // (components/arrival-soundoff/BulkRecordArrivalModal.tsx).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !isPending) onClose()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [isPending, onClose])

  const selected = stores.filter((s) => checked[keyOf(s)] && (direction === 'idof' || s.canReshapeWindow))
  const done = !!result && !result.error && result.failed === 0
  const dateProblem = !fromDate ? 'Pick the date the new hours start on to resolve.'
    : fromDate > today ? 'Pick today or an earlier date to resolve.' : null

  // Restore the prior duty windows for a window-direction resolve (Undo from the
  // toast). Runs outside the transition — the modal may have already unmounted
  // (the banner re-renders to null once drift clears) but the toast persists.
  //
  // The undo action no longer revalidatePath()s, so this safeRefresh() is the ONE
  // repaint per click. It loops per item and may have restored some before the call
  // rejects, so it runs on success, partial failure AND rejection; only a top-level
  // refusal (`{ error }`, nothing restored) skips it. A rejection toasts (the modal
  // is gone by now) instead of surfacing as an unhandled rejection. Every repaint goes through the probe (useSafeRefresh, h34): after a RETURNED result
  // the server just answered, so the probe is a formality; a returned refusal repaints only when an earlier rejection's refresh is still owed.
  const doUndoWindow = async (undoItems: UndoWindowItem[]) => {
    let repaint = true
    try {
      const res = await undoBulkResolveDrift({ items: undoItems })
      // The action returned (ok, partial or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier
      // rejected undo is stale (h34). `owed`: that rejected call may have written and nothing has repainted since.
      const owed = noteServerReached()
      if (res.error) { repaint = owed; toast.error(res.error); return }
      const n = res.reverted ?? undoItems.length
      toast.success(`Reverted ${n} shift${n === 1 ? '' : 's'}`)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'drift:undo-window')
      repaint = false
      const refreshed = isSignedOutRejection(e) ? 'skipped' : await safeRefresh()
      toast.error(actionFailureText(e, UNDO_CONNECTION_ERROR + (refreshed === 'refreshed' ? REFRESHED_SENTENCE : '')))
    } finally {
      if (repaint) void safeRefresh()
    }
  }

  // IDOF (signed-record) undo. Unlike the window undo, this is DELIBERATE: a
  // confirm step gates the restore because it rewrites signed records. It lives
  // on the toast layer (not inside the modal) because the resolve's own
  // router.refresh() re-renders the route and unmounts the modal/banner — the
  // toast is the only surface that survives. Two taps: "Undo…" then "Restore".
  // Same repaint rule as doUndoWindow (undoMatchIdofHours → restoreIdofHours no longer revalidate).
  const doUndoIdof = async (items: UndoIdofItem[]) => {
    let repaint = true
    try {
      const res = await undoMatchIdofHours({ items })
      // The action returned (ok, partial or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier
      // rejected undo is stale (h34). `owed`: that rejected call may have written and nothing has repainted since.
      const owed = noteServerReached()
      if (res.error) { repaint = owed; toast.error(res.error); return }
      const n = res.reverted ?? items.length
      const failedCount = res.failed?.length ?? 0
      // Surface partial failures the way the forward modal does (don't claim a
      // clean restore when some shifts couldn't be rolled back).
      if (failedCount > 0) toast.warning(`Restored ${n} shift${n === 1 ? '' : 's'}, ${failedCount} failed. The list has been refreshed.`)
      else toast.success(`Restored ${n} shift${n === 1 ? '' : 's'}`)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'drift:undo-idof')
      repaint = false
      const refreshed = isSignedOutRejection(e) ? 'skipped' : await safeRefresh()
      toast.error(actionFailureText(e, UNDO_CONNECTION_ERROR + (refreshed === 'refreshed' ? REFRESHED_SENTENCE : '')))
    } finally {
      if (repaint) void safeRefresh()
    }
  }
  const confirmAndUndoIdof = (items: UndoIdofItem[]) => {
    const totalRows = items.reduce((n, i) => n + i.undo.lines.length, 0)
    toast.warning(`Undo — restore ${totalRows} signed IDOF record${totalRows === 1 ? '' : 's'}?`, {
      description: 'This rewrites billing & deviation back and is written to the audit log.',
      duration: Infinity,
      action: { label: 'Restore', onClick: () => { void doUndoIdof(items) } },
      cancel: { label: 'Keep changes', onClick: () => {} },
    })
  }

  // The action no longer revalidatePath()s (nor do the per-item writes it loops),
  // so this safeRefresh() is the ONE repaint per click. It runs on every path
  // where the batch may already have written — success, partial failure, and a
  // REJECTED call (the loop can have written items before the connection dropped)
  // — and is skipped only for a top-level refusal, which wrote nothing.
  const submit = () => startTransition(async () => {
    setResult(null)
    const items = selected.map((s) => ({
      detachmentId: s.detachmentId,
      shift: s.shift,
      lines: s.idofRows.map(toShownLine),
      newHours: direction === 'idof' ? s.windowHours : s.idofHours,
      windowStart: s.windowStart,
    }))
    let repaint = true
    try {
      const res = await bulkResolveDrift({ direction, reason: reason || undefined, fromDate: direction === 'idof' ? fromDate : undefined, items })
      // The action returned (ok, partial or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier
      // rejected resolve is stale (h34). `owed`: that rejected call may have written and nothing has repainted since.
      const owed = noteServerReached()
      // Errors (top-level or per-item) stay inline in the modal where the user is
      // looking; the toast is reserved for the positive "it worked" confirmation.
      if (res.error) { repaint = owed; setResult({ updated: 0, failed: items.length, error: res.error }); return }
      const updated = res.updated ?? 0
      const failedCount = res.failed?.length ?? 0
      // The IDOF direction's reasons are fixed sentences that say what to do for that store.
      const reasons = direction !== 'idof' ? undefined : res.failed?.map((f) =>
        `${stores.find((s) => s.detachmentId === f.detachmentId)?.name ?? 'A store'} (${f.shift.toUpperCase()}): ${f.error}`)
      setResult({ updated, failed: failedCount, reasons })
      if (updated > 0) {
        const failedSet = new Set((res.failed ?? []).map((f) => `${f.detachmentId}:${f.shift}`))
        if (direction === 'window') {
          // Non-destructive window reshape: transient toast-undo, refresh immediately.
          const undoItems: UndoWindowItem[] = selected
            .filter((s) => s.windowStart != null && !failedSet.has(keyOf(s)))
            .map((s) => ({
              detachmentId: s.detachmentId, shift: s.shift,
              start: s.windowStart, end: addHoursToTime(s.windowStart as string, s.windowHours),
            }))
          toast.success(
            `Fixed ${updated} drift${updated === 1 ? '' : 's'}`,
            undoItems.length > 0
              ? { duration: 10000, action: { label: 'Undo', onClick: () => { void doUndoWindow(undoItems) } } }
              : undefined,
          )
        } else {
          // Signed-record rewrite: refresh immediately (like window), but offer a
          // DELIBERATE, confirm-gated Undo on the toast. The resolve returns what
          // it wrote, so the restore takes back exactly that.
          const undoItems: UndoIdofItem[] = res.undo ?? []
          toast.success(
            `Updated IDOF records for ${updated} shift${updated === 1 ? '' : 's'}`,
            undoItems.length > 0
              // 12s (vs window's 10s) — a touch longer to read + act on the two-step undo.
              ? { duration: 12000, action: { label: 'Undo…', onClick: () => { confirmAndUndoIdof(undoItems) } } }
              : undefined,
          )
        }
      }
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'drift:bulk-resolve')
      // A rejected call (network drop / deploy) can land after earlier items were
      // written: say so inline, and fall through to the repaint below.
      repaint = false
      setResult({ updated: 0, failed: items.length, error: actionFailureText(e, RESOLVE_CONNECTION_ERROR) })
      // Inside the transition: the lock must not drop before the (probed) repaint is decided. The typed reason stays (local state).
      // The sentence claiming a refresh is added only once one really ran (an unreachable / skipped probe leaves the list as it was).
      const refreshed = isSignedOutRejection(e) ? 'skipped' : await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      if (refreshed === 'refreshed') setResult((prev) => (prev?.error ? { ...prev, error: prev.error + REFRESHED_SENTENCE } : prev))
    } finally {
      // Inside the transition: the lock must not drop before the (probed) repaint is decided. The typed reason stays (local state).
      if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  })

  return (
    // tap-ok: full-screen backdrop — the dialog panel inside is the real target
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto" onClick={() => { if (!isPending) onClose() }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="bulk-drift-dialog-title" className="bg-white rounded-xl shadow-xl border border-gray-200 w-full max-w-2xl my-8" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-100">
          <h2 id="bulk-drift-dialog-title" className="text-base font-bold text-gray-900">Resolve all drift · {clientLabel}</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            {stores.length} shift{stores.length === 1 ? '' : 's'} disagree with their signed IDOF. Pick which side is correct, then confirm.
          </p>
        </div>

        <div className="px-5 py-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label className={`flex gap-2 items-start border rounded-lg p-3 text-xs cursor-pointer ${direction === 'window' ? 'border-blue-300 bg-blue-50' : 'border-gray-200'}`}>
              {/* tap-ok: wrapped by this label's own multi-line p-3 card (title
                  + description, comfortably >44px tall) — the whole card is
                  the tap target, not the 16px dot */}
              <input type="radio" name="bulk-dir" checked={direction === 'window'} onChange={() => setDirection('window')} className="mt-0.5" />
              <span>
                <b>Trust IDOFs → update duty windows</b>
                <span className="block text-gray-500">Reshapes each duty window to its authorized IDOF length (keeps the start). No signed records change.</span>
              </span>
            </label>
            <label className={`flex gap-2 items-start border rounded-lg p-3 text-xs cursor-pointer ${direction === 'idof' ? 'border-orange-300 bg-orange-50' : 'border-gray-200'}`}>
              {/* tap-ok: wrapped by this label's own multi-line p-3 card (title
                  + description, comfortably >44px tall) — the whole card is
                  the tap target, not the 16px dot */}
              <input type="radio" name="bulk-dir" checked={direction === 'idof'} onChange={() => setDirection('idof')} className="mt-0.5" />
              <span>
                <b>Trust duty windows → update IDOFs</b> <span className="text-[10px] font-semibold text-red-700">signed records</span>
                <span className="block text-gray-500">Rewrites every contributing IDOF row to the window length. Audited; changes billing &amp; deviation.</span>
              </span>
            </label>
          </div>

          {direction === 'window' && stores.some((s) => !s.canReshapeWindow) && (
            <div className="text-[11px] text-amber-700 bg-amber-50 rounded px-2 py-1">
              {stores.filter((s) => !s.canReshapeWindow).length} shift{stores.filter((s) => !s.canReshapeWindow).length === 1 ? '' : 's'} have multiple IDOF rates and can&apos;t be matched by one window — switch to &ldquo;update IDOFs&rdquo; to resolve them.
            </div>
          )}

          <div className="border border-gray-200 rounded-lg overflow-auto max-h-[45dvh]">
            <table className="w-full text-xs">
              <thead className="bg-gray-50 sticky top-0">
                <tr className="text-left text-gray-500">
                  <th className="px-2 py-2 w-8"></th>
                  <th className="px-2 py-2">Branch</th>
                  <th className="px-2 py-2">Shift</th>
                  <th className="px-2 py-2">Now</th>
                  <th className="px-2 py-2">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {stores.map((s) => {
                  const k = keyOf(s)
                  const windowBlocked = direction === 'window' && !s.canReshapeWindow
                  const resultText = direction === 'idof'
                    ? `IDOF → ${fmtHrs(s.windowHours)}h`
                    : (s.canReshapeWindow ? `Window → ${fmtHrs(s.idofHours)}h` : 'Use IDOF (mixed rates)')
                  return (
                    <tr key={k} className={(checked[k] && !windowBlocked) ? '' : 'opacity-40'}>
                      <td className="px-2 py-1.5">
                        <label className={cn(TAP_MD, 'flex items-center justify-center')}>
                          {/* tap-ok: native checkbox wrapped by this <label>,
                              which carries TAP_MD — the label IS the 44px row */}
                          <input type="checkbox" disabled={windowBlocked}
                            title={windowBlocked ? "Multiple IDOF rates — switch to the 'update IDOFs' direction to include this shift" : undefined}
                            checked={!!checked[k] && !windowBlocked}
                            onChange={(e) => setChecked((c) => ({ ...c, [k]: e.target.checked }))} />
                        </label>
                      </td>
                      <td className="px-2 py-1.5 font-medium text-gray-900">{s.name}</td>
                      <td className="px-2 py-1.5 uppercase text-gray-600">{s.shift}</td>
                      <td className="px-2 py-1.5 text-gray-600">{fmtHrs(s.windowHours)}h ≠ {s.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}</td>
                      <td className="px-2 py-1.5 font-semibold text-gray-900">{resultText}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {direction === 'idof' && (
            <div className="text-xs text-muted-foreground">
              <label htmlFor="bulk-drift-from" className="mb-1 block font-semibold text-foreground">New hours start on</label>
              <Input id="bulk-drift-from" type="date" required max={today} value={fromDate} onChange={(e) => setFromDate(e.target.value)}
                aria-describedby="bulk-drift-from-help" className={cn(TAP_MD, 'text-foreground md:text-xs')} />
              <div id="bulk-drift-from-help" className="mt-1">
                {dateProblem && <p className="text-warning-fg">{dateProblem}</p>}
                <p>Before this date, each line keeps its old hours. Stores that changed on different dates need separate runs.</p>
                {selected.some((s) => s.idofRows.some((r) => r.bothShifts)) && <p>Some lines cover day and night, so both shifts change.</p>}
              </div>
            </div>
          )}

          {direction === 'idof' && (
            <input value={reason} onChange={(e) => setReason(e.target.value)}
              placeholder="Reason (optional, written to the audit log)"
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1.5 text-base md:text-xs')} />
          )}

          {result && (
            <div className={`text-xs rounded-lg px-3 py-2 ${result.error ? 'bg-red-50 text-red-700' : result.failed > 0 ? 'bg-amber-50 text-amber-800' : 'bg-emerald-50 text-emerald-700'}`}>
              {result.error
                ? result.error
                : `Updated ${result.updated} shift${result.updated === 1 ? '' : 's'}.${result.failed > 0 ? ` ${result.failed} failed.` : ''}`}
              {result.reasons?.map((r) => <p key={r} className="mt-1">{r}</p>)}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-100 flex items-center justify-between gap-2">
          <span className="text-xs text-gray-500">{selected.length} of {stores.length} selected</span>
          <div className="flex gap-2">
            <button type="button" onClick={onClose}
              className={cn(TAP_MD, 'text-sm bg-gray-100 text-gray-700 rounded-lg px-3 py-1.5 hover:bg-gray-200')}>
              {done ? 'Close' : 'Cancel'}
            </button>
            <button type="button" disabled={isPending || selected.length === 0 || done || (direction === 'idof' && dateProblem !== null)} onClick={submit}
              className={cn(TAP_MD, 'text-sm bg-blue-600 text-white rounded-lg px-3 py-1.5 hover:bg-blue-700 disabled:opacity-50')}>
              {isPending ? 'Resolving…' : `Resolve ${selected.length}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Compact per-row "Resolve" trigger for the anomaly drill — opens the bulk
 *  modal scoped to a single drifting store-shift. Reuses the exact same
 *  resolve+undo flow as the banner. */
export function ResolveDriftRowButton({ store }: { store: DriftingStore }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`Resolve drift for ${store.name} ${store.shift === 'ds' ? 'Day Shift' : 'Night Shift'}`}
        className={cn(TAP_MD, 'shrink-0 text-xs font-medium text-yellow-800 bg-yellow-100 border border-yellow-300 rounded px-2 py-1 hover:bg-yellow-200')}
      >
        Resolve
      </button>
      {open && <BulkResolveDriftModal stores={[store]} clientLabel={store.name} onClose={() => setOpen(false)} />}
    </>
  )
}
