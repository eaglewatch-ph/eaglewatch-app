// components/reports/dq-fix/FixDqDialog.tsx
//
// Preview → confirm dialog for one store-shifts Data-quality item. Shows the
// suggested fix (editable), the evidence behind it, warnings (+ a visible,
// copyable note for the SA), and the alternatives. Confirm runs the matching
// server action; success toasts with Undo and refreshes ONCE through the safe refresh (the
// actions never revalidatePath). Link options (file IDOF / open store)
// navigate instead of confirming. Per-dialog busy state, not a page-wide
// transition.

'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { TERMINATION_COPY } from '@/lib/detachments/termination'
import CloseStoreWarning from '@/components/admin/clients/CloseStoreWarning'
import type { DqFix, FixOption } from '@/lib/store-shifts/dq-fix-suggest'
import { backfillDutyWindows, undoBackfillDutyWindows } from '@/app/dashboard/admin/master-lists/stores/backfill-window-actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  clearDutyWindow, undoClearDutyWindow, terminateDetachmentFromDq, undoTerminateDetachmentFromDq, notifySaAboutDq,
} from '@/app/dashboard/admin/master-lists/stores/dq-fix-actions'

/** Spec §2.1: the success toast that carries Undo stays up for 10 s (sonner default is 4 s). */
const UNDO_TOAST_MS = 10_000

type Props = {
  fix: DqFix; options: FixOption[]; dayOnly: boolean; open: boolean; onOpenChange: (o: boolean) => void
  /** The server's PHT date (never read from the client clock): the End-date cap and the matching
   *  Confirm guard. Optional so a caller without it just skips the cap (the server still refuses). */
  today?: string
  /** Viewer holds master-lists edit — the gate notifySaAboutDq re-checks. Hides Notify SA when false. */
  canNotifySa?: boolean
  /** This (store, shift)'s SA was already asked inside the dedupe window (`DqFixContext.backfill[detId].asked`):
   *  show a hint. Notify SA stays enabled — the server answers already_sent, never a second message. */
  alreadyAsked?: boolean
}

type OkResult = {
  ok: true
  message?: string
  /** The write went through but part of it did not (terminate / undo-terminate): warn, don't celebrate. */
  partial?: true
  applied?: number
  skipped?: number
  failed?: { id: string; error: string }[]
  undo?: { token: string }
}

// Reads both { ok:false, error } and the rate limiter's { error, message, retryAfter }.
function errorOf(res: unknown, fallback: string): string {
  if (res && typeof res === 'object') {
    const r = res as { message?: unknown; error?: unknown }
    if (typeof r.error === 'string' && r.error) return typeof r.message === 'string' && r.message ? r.message : r.error
  }
  return fallback
}
const isOk = (res: unknown): res is OkResult =>
  !!res && typeof res === 'object' && (res as { ok?: unknown }).ok === true

const isLink = (o: FixOption) => o.action === 'file_idof_increase' || o.action === 'file_idof_decrease' || o.action === 'open_link'

// The heading under the title follows what Confirm will send: the option's own label embeds the
// SUGGESTED window / end date, which the admin may have edited since.
function describe(o: FixOption, start: string, end: string, endDate: string): string {
  if (o.action === 'fill_window') return `Add ${o.shift} shift times${start || end ? ` ${start || '–'}–${end || '–'}` : ''}`
  if (o.action === 'terminate') return `Terminate store (termination date ${endDate || '–'})`
  return o.label
}

const optionKey = (o: FixOption) => `${o.action}|${o.label}`

const NOTHING_FILLED = 'Nothing was filled — those shift times were set or changed since. Reload to see them.'

export default function FixDqDialog({ fix, options, dayOnly, today, open, onOpenChange, canNotifySa = false, alreadyAsked = false }: Props) {
  const safeRefresh = useSafeRefresh()
  const [selected, setSelected] = useState<FixOption>(options[0])
  const [start, setStart] = useState(options[0]?.window?.start ?? '')
  const [end, setEnd] = useState(options[0]?.window?.end ?? '')
  const [endDate, setEndDate] = useState(options[0]?.endDate ?? '')
  const [clearSlots, setClearSlots] = useState((options[0]?.slotCount ?? 0) > 0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Notify SA has its own state: it never gates Confirm, and "sent" locks only its own button.
  const [notifyBusy, setNotifyBusy] = useState(false)
  const [notified, setNotified] = useState(false)

  function choose(o: FixOption) {
    setSelected(o); setError(null)
    setStart(o.window?.start ?? ''); setEnd(o.window?.end ?? '')
    setEndDate(o.endDate ?? ''); setClearSlots((o.slotCount ?? 0) > 0)
  }
  // Reset to the primary each time the dialog opens.
  useEffect(() => { if (open && options[0]) choose(options[0]) }, [open]) // eslint-disable-line react-hooks/exhaustive-deps -- reset only on open

  async function copyNote() {
    if (!fix.saNote) return
    try { await navigator.clipboard.writeText(fix.saNote); toast.success('Note copied') }
    catch { toast.error('Could not copy — select the text instead') }
  }

  // Sends the SA note in-app. Only the store + shift go to the server — it re-derives the text
  // and the recipients, so what is sent is always what the server would show.
  async function notifySa() {
    if (notifyBusy || notified) return
    setNotifyBusy(true)
    try {
      const res: unknown = await notifySaAboutDq({ detId: fix.detId, shift: fix.shift })
      if (!isOk(res)) { toast.error(errorOf(res, 'Could not notify the SA.')); return }
      // partial: it reached someone but not everyone — warn, yet lock the button (a repeat is refused anyway).
      if (res.partial) toast.warning(res.message || 'Sent to part of the store’s SAs.')
      else toast.success(res.message || 'SA notified')
      setNotified(true)
    } catch (e) {
      toast.error(actionFailureText(e, 'Could not reach the server. Reload the page and try again.'))
    } finally {
      setNotifyBusy(false)
    }
  }

  async function runUndo(kind: FixOption['action'], token: string) {
    try {
      const res = kind === 'fill_window' ? await undoBackfillDutyWindows({ token })
        : kind === 'clear_window' ? await undoClearDutyWindow({ token })
        : await undoTerminateDetachmentFromDq({ token })
      if (!isOk(res)) { toast.error(errorOf(res, 'Undo failed')); return }
      if (kind === 'fill_window') {
        if ((res.skipped ?? 0) > 0) toast.warning('Undo skipped — the shift times were changed since.')
        else toast.success('Undone')
      } else {
        // clear/terminate undo messages report anything they skipped; `partial` marks those.
        if (res.partial) toast.warning(res.message || 'Undone, but part of it was skipped.')
        else toast.success(kind === 'clear_window' ? 'Shift times restored' : res.message || 'Undone')
      }
      void safeRefresh() // no lock on the Undo toast action: a plain repaint
    } catch (e) {
      toast.error(actionFailureText(e, 'Undo failed — could not reach the server.'))
    }
  }

  async function confirm() {
    setBusy(true); setError(null)
    try {
      let res: unknown
      if (selected.action === 'fill_window') {
        const pair = selected.shift === 'day' ? { dsStart: start, dsEnd: end } : { nsStart: start, nsEnd: end }
        res = await backfillDutyWindows({ items: [{ detId: fix.detId, ...pair }], dayOnly })
      } else if (selected.action === 'clear_window') {
        res = await clearDutyWindow({
          detId: fix.detId, shift: selected.shift,
          ...(selected.expected ? { expected: selected.expected } : {}),
        })
      } else if (selected.action === 'terminate') {
        res = await terminateDetachmentFromDq({
          detId: fix.detId, endDate, clearSlots,
          ...(selected.expectedStatus ? { expectedStatus: selected.expectedStatus } : {}),
        })
      } else {
        return
      }
      if (!isOk(res)) { setError(errorOf(res, 'Could not apply the fix.')); return }

      // Clearing is worded here, not from the action's message: on screen it is always "shift times".
      let message = selected.action === 'clear_window' ? `${fix.store}: ${selected.shift} shift times removed` : res.message ?? `${fix.store}: shift times added`
      let warn = res.partial === true
      if (selected.action === 'fill_window') {
        const failed = res.failed ?? []
        if ((res.applied ?? 0) === 0) {
          setError(failed[0]?.error || NOTHING_FILLED)
          return
        }
        const skipped = res.skipped ?? 0
        if (skipped > 0 || failed.length > 0) {
          warn = true
          message = `${fix.store}: shift times added, but ${skipped} skipped and ${failed.length} failed.`
        }
      }
      const token = res.undo?.token
      const kind = selected.action
      const opts = token ? { duration: UNDO_TOAST_MS, action: { label: 'Undo', onClick: () => void runUndo(kind, token) } } : undefined
      if (warn) toast.warning(message, opts)
      else toast.success(message, opts)
      onOpenChange(false)
      void safeRefresh() // the dialog unmounts on close, so no lock survives it: the refresh is issued by the layout settler and the server guards refuse a stale re-confirm
    } catch (e) {
      setError(actionFailureText(e, 'Could not reach the server. Reload the page and try again.'))
    } finally {
      setBusy(false)
    }
  }

  const endDateInFuture = !!today && !!endDate && endDate > today
  const input = cn(TAP_MD, 'rounded border border-gray-300 px-2 py-1 text-base md:text-sm')
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o) }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{fix.store} · {fix.shift === 'day' ? 'Day' : 'Night'} shift</DialogTitle>
          <DialogDescription>{describe(selected, start, end, endDate)}</DialogDescription>
        </DialogHeader>

        {fix.evidence.length > 0 && (
          <ul className="space-y-0.5 text-sm text-gray-600" aria-label="Evidence">
            {fix.evidence.map((e) => <li key={e}>{e}</li>)}
          </ul>
        )}

        {(fix.warnings.length > 0 || fix.saNote) && (
          <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="note">
            {fix.warnings.map((w) => <p key={w}>{w}</p>)}
            {fix.saNote && (
              <>
                <p className="select-all rounded bg-white/60 p-2 text-xs">{fix.saNote}</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={copyNote}>Copy note for SA</Button>
                  {canNotifySa && (
                    <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={notifyBusy || notified} onClick={notifySa}>
                      {notified ? 'Sent' : notifyBusy ? 'Sending…' : 'Notify SA'}
                    </Button>
                  )}
                  {canNotifySa && alreadyAsked && !notified && <span className="self-center text-xs text-gray-500">Already asked this week</span>}
                </div>
              </>
            )}
          </div>
        )}

        {selected.action === 'fill_window' && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <label className="flex items-center gap-1">Start
              <input type="time" aria-label="Shift start" value={start} onChange={(e) => setStart(e.target.value)} className={input} />
            </label>
            <label className="flex items-center gap-1">End
              <input type="time" aria-label="Shift end" value={end} onChange={(e) => setEnd(e.target.value)} className={input} />
            </label>
          </div>
        )}

        {selected.action === 'terminate' && (
          <div className="space-y-2 text-sm">
            <label className="flex items-center gap-2">Termination date
              <input type="date" aria-label="Termination date" max={today} value={endDate} onChange={(e) => setEndDate(e.target.value)} className={input} />
            </label>
            {endDateInFuture && <p className="text-xs text-red-600">{TERMINATION_COPY.future}</p>}
            {open && <CloseStoreWarning stores={{ mode: 'ids', ids: [fix.detId] }} endDate={endDate} today={today} />}
            {(selected.slotCount ?? 0) > 0 && (
              <label className={cn(TAP_MD, 'flex items-center gap-2')}>
                <input type="checkbox" checked={clearSlots} onChange={(e) => setClearSlots(e.target.checked)} />
                Also clear {selected.slotCount} guard slot{selected.slotCount === 1 ? '' : 's'}
              </label>
            )}
          </div>
        )}

        {options.length > 1 && (
          <div className="flex flex-wrap gap-2 border-t pt-3">
            <span className="w-full text-xs text-gray-500">Other options</span>
            {options.filter((o) => optionKey(o) !== optionKey(selected)).map((o) => (
              <Button key={optionKey(o)} type="button" variant="ghost" size="sm" className={TAP_MD} onClick={() => choose(o)}>{o.label}</Button>
            ))}
          </div>
        )}

        {error && <p className="text-sm text-red-600" role="alert">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
          {isLink(selected) ? (
            <Button asChild className={TAP_MD}>
              <Link href={selected.href ?? '#'} className={TAP_MD}>{selected.action === 'open_link' ? 'Open store page' : 'Open IDOF form'}</Link>
            </Button>
          ) : (
            <Button type="button" className={TAP_MD} disabled={busy || (selected.action === 'fill_window' && (!start || !end)) || (selected.action === 'terminate' && (!endDate || endDateInFuture))} onClick={confirm}>
              {busy ? 'Applying…' : 'Confirm'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
