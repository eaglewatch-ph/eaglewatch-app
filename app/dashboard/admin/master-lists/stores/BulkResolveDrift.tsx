'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { bulkResolveDrift, undoBulkResolveDrift, undoMatchIdofHours, type UndoWindowItem, type UndoIdofItem } from './bulk-drift-actions'
import { fmtHrs, addHoursToTime, sharedIdofConflict, toShownLine, type DriftingStore } from './duty-utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useToday } from '@/lib/datetime/today-context'
import { StatusChip } from '@/components/ui/status-chip'

function keyOf(s: DriftingStore): string { return `${s.detachmentId}:${s.shift}` }

// Distinct signed records whose hours an "update IDOFs" run changes. Same comparison as matchIdofHours: a row already at the window hours
// is not rewritten. A Set, as one row can serve both shifts.
function changedRecordCount(shifts: DriftingStore[]): number {
  return new Set(shifts.flatMap((s) => s.idofRows.filter((r) => Number(r.currentHours) !== s.windowHours).map((r) => r.id))).size
}

// Toast shown when an Undo call rejects (network drop / deploy): some shifts may already be restored.
// The "list has been refreshed" sentence is added only when the probed refresh actually ran.
const UNDO_CONNECTION_ERROR = 'Undo failed — check your connection and try again. Some shifts may already be restored.'
const REFRESHED_SENTENCE = ' The list has been refreshed.'
const RESOLVE_CONNECTION_ERROR = 'Resolve failed — check your connection and try again. Some shifts may already be updated.'

/** Warning banner shown above the Manpower tables when an admin has drifting
 *  store-shifts to reconcile. Opens the bulk modal. */
export function BulkResolveDriftBanner({ stores, clientLabel }: { stores: DriftingStore[]; clientLabel: string }) {
  const [open, setOpen] = useState(false)
  if (stores.length === 0) return null
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning-border bg-warning-surface px-4 py-3">
        <div className="min-w-0 flex-1 basis-56 text-sm text-warning-fg-strong">
          <b>{stores.length}</b>{' '}
          {stores.length === 1 ? 'shift has a duty window that disagrees with the signed IDOF.' : 'shifts have duty windows that disagree with the signed IDOF.'}
        </div>
        <Button type="button" size="sm" onClick={() => setOpen(true)} className={TAP_MD}>
          Resolve all drift
        </Button>
      </div>
      {open && <BulkResolveDriftModal stores={stores} clientLabel={clientLabel} onClose={() => setOpen(false)} />}
    </>
  )
}

function BulkResolveDriftModal({ stores, clientLabel, onClose }: {
  stores: DriftingStore[]; clientLabel: string; onClose: () => void
}) {
  const safeRefresh = useSafeRefresh()
  // The window only mounts while open and has no Radix trigger, so what had the focus is read now and given it back by hand.
  const [opener] = useState(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)))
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

  const selected = stores.filter((s) => checked[keyOf(s)] && (direction === 'idof' || s.canReshapeWindow))
  const done = !!result && !result.error && result.failed === 0
  const dateProblem = !fromDate ? 'Pick the date the new hours start on to resolve.'
    : fromDate > today ? 'Pick today or an earlier date to resolve.' : null
  const signedCount = changedRecordCount(selected)
  // The server refuses the same case: one signed record cannot be set to two lengths.
  const conflict = direction === 'idof'
    ? sharedIdofConflict(selected.map((s) => ({ name: s.name, idofIds: s.idofRows.map((r) => r.id), newHours: s.windowHours })))
    : null
  const mixedCount = stores.filter((s) => !s.canReshapeWindow).length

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
    // Nothing closes it while the batch runs: a later failure would have nowhere to show.
    <Dialog open onOpenChange={(next) => { if (!next && !isPending) onClose() }}>
      <DialogContent
        showCloseButton={false}
        onClick={(e) => e.stopPropagation()}
        // The toasts (Undo, Restore, Retry) sit over this window: they stay clickable, and clicking one does not close it.
        onInteractOutside={(e) => { if ((e.target as Element).closest?.('[data-sonner-toaster]')) e.preventDefault() }}
        onCloseAutoFocus={(e) => { e.preventDefault(); opener?.focus() }}
        className="flex max-h-[90dvh] flex-col gap-0 p-0 text-left sm:max-w-2xl [body:has(&)_[data-sonner-toaster]]:pointer-events-auto"
      >
        <DialogHeader className="gap-1 border-b px-4 py-3 text-left">
          <DialogTitle className="break-words text-base leading-snug">Resolve all drift · {clientLabel}</DialogTitle>
          <DialogDescription className="text-xs">
            {stores.length === 1 ? '1 shift disagrees with its signed IDOF.' : `${stores.length} shifts disagree with their signed IDOF.`}{' '}
            Pick which side is correct, then confirm.
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 space-y-3 overflow-y-auto px-4 py-3">
          <div role="radiogroup" aria-label="Which side is correct" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className={cn('flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-xs', direction === 'window' && 'border-primary bg-info-bg')}>
              {/* tap-ok: wrapped by this label's own multi-line p-3 card (title
                  + description, comfortably >44px tall) — the whole card is
                  the tap target, not the 16px dot */}
              <input type="radio" name="bulk-dir" checked={direction === 'window'} onChange={() => setDirection('window')} className="mt-0.5 accent-primary" />
              <span>
                <b>Trust IDOFs → update duty windows</b>
                <span className="block text-muted-foreground">Reshapes each duty window to its authorized IDOF length (keeps the start). No signed records change.</span>
              </span>
            </label>
            <label className={cn('flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-xs', direction === 'idof' && 'border-destructive bg-danger-bg')}>
              {/* tap-ok: wrapped by this label's own multi-line p-3 card (title
                  + description, comfortably >44px tall) — the whole card is
                  the tap target, not the 16px dot */}
              <input type="radio" name="bulk-dir" checked={direction === 'idof'} onChange={() => setDirection('idof')} className="mt-0.5 accent-primary" />
              <span>
                <b>Trust duty windows → update IDOFs</b> <StatusChip tone="danger">signed records</StatusChip>
                <span className="block text-muted-foreground">Rewrites every contributing IDOF row to the window length. Audited; changes billing &amp; deviation.</span>
              </span>
            </label>
          </div>

          {direction === 'window' && mixedCount > 0 && (
            <div className="rounded-md bg-warning-bg px-2 py-1 text-xs text-warning-fg">
              {mixedCount === 1
                ? <>1 shift has multiple IDOF rates and can&apos;t be matched by one window — switch to &ldquo;update IDOFs&rdquo; to resolve it.</>
                : <>{mixedCount} shifts have multiple IDOF rates and can&apos;t be matched by one window — switch to &ldquo;update IDOFs&rdquo; to resolve them.</>}
            </div>
          )}

          {conflict && (
            <div role="alert" className="break-words rounded-md bg-warning-bg px-2 py-1 text-xs text-warning-fg">
              {conflict.name}: the day shift and the night shift use the same signed IDOF record, but their duty windows are different
              lengths. One record can hold only one length. Untick one shift, or correct one duty window first.
            </div>
          )}

          <div className="max-h-[45dvh] overflow-auto rounded-lg border">
            {/* Below `sm` each row stacks beside its checkbox: four columns do not fit a phone. */}
            <table className="w-full text-xs max-sm:block">
              <thead className="sticky top-0 bg-muted max-sm:hidden">
                <tr className="text-left text-muted-foreground">
                  <th className="w-8 px-2 py-2"><span className="sr-only">Include</span></th>
                  <th className="px-2 py-2">Branch</th>
                  <th className="px-2 py-2">Shift</th>
                  <th className="px-2 py-2">Now</th>
                  <th className="px-2 py-2">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y max-sm:block">
                {stores.map((s) => {
                  const k = keyOf(s)
                  const windowBlocked = direction === 'window' && !s.canReshapeWindow
                  const picked = !!checked[k] && !windowBlocked
                  // Said in words: a row left out must not rest on its shading alone.
                  const resultText = windowBlocked
                    ? 'Use IDOF (mixed rates)'
                    : !picked ? 'Not included'
                      : direction === 'idof' ? `IDOF → ${fmtHrs(s.windowHours)}h` : `Window → ${fmtHrs(s.idofHours)}h`
                  const cell = 'px-2 py-1.5 max-sm:block max-sm:py-0.5'
                  return (
                    <tr key={k} className={cn('max-sm:grid max-sm:grid-cols-[auto_1fr] max-sm:py-1', !picked && 'bg-muted text-muted-foreground')}>
                      <td className="px-2 py-1.5 max-sm:row-span-4">
                        <label className={cn(TAP_MD, 'flex items-center justify-center')}>
                          {/* tap-ok: native checkbox wrapped by this <label>,
                              which carries TAP_MD — the label IS the 44px row */}
                          <input type="checkbox" disabled={windowBlocked} className="size-4 accent-primary"
                            aria-label={`Include ${s.name}, ${s.shift === 'ds' ? 'day shift' : 'night shift'}`}
                            title={windowBlocked ? "Multiple IDOF rates — switch to the 'update IDOFs' direction to include this shift" : undefined}
                            checked={picked}
                            onChange={(e) => setChecked((c) => ({ ...c, [k]: e.target.checked }))} />
                        </label>
                      </td>
                      <td className={cn(cell, 'break-words font-medium')}>{s.name}</td>
                      <td className={cell}>{s.shift === 'ds' ? 'Day shift' : 'Night shift'}</td>
                      <td data-label="Now: " className={cn(cell, 'max-sm:before:content-[attr(data-label)]')}>{fmtHrs(s.windowHours)}h ≠ {s.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}</td>
                      <td data-label="Result: " className={cn(cell, 'font-semibold max-sm:before:content-[attr(data-label)]')}>{resultText}</td>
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
            <Input value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason"
              placeholder="Reason (optional, written to the audit log)"
              className={TAP_MD} />
          )}

          {result && (
            <div role={result.error ? 'alert' : 'status'}
              className={cn('rounded-lg px-3 py-2 text-xs', result.error ? 'bg-danger-bg text-danger-fg' : result.failed > 0 ? 'bg-warning-bg text-warning-fg' : 'bg-success-bg text-success-fg')}>
              {result.error
                ? result.error
                : `Updated ${result.updated} shift${result.updated === 1 ? '' : 's'}.${result.failed > 0 ? ` ${result.failed} failed.` : ''}`}
              {result.reasons?.map((r) => <p key={r} className="mt-1">{r}</p>)}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
          <span className="text-xs text-muted-foreground">{selected.length} of {stores.length} selected</span>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={isPending} onClick={onClose} className={TAP_MD}>
              {done ? 'Close' : 'Cancel'}
            </Button>
            <Button type="button" size="sm" variant={direction === 'idof' ? 'destructive' : 'default'}
              disabled={isPending || selected.length === 0 || done || !!conflict || (direction === 'idof' && dateProblem !== null)} onClick={submit} className={TAP_MD}>
              {isPending ? 'Resolving…'
                : direction === 'idof' ? `Update ${signedCount} signed IDOF${signedCount === 1 ? '' : 's'}`
                  : `Resolve ${selected.length}`}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Compact per-row "Resolve" trigger for the anomaly drill — opens the bulk
 *  modal scoped to a single drifting store-shift. Reuses the exact same
 *  resolve+undo flow as the banner. */
export function ResolveDriftRowButton({ store }: { store: DriftingStore }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)} className={TAP_MD}
        aria-label={`Resolve drift for ${store.name} ${store.shift === 'ds' ? 'Day Shift' : 'Night Shift'}`}>
        Resolve
      </Button>
      {open && <BulkResolveDriftModal stores={[store]} clientLabel={store.name} onClose={() => setOpen(false)} />}
    </>
  )
}
