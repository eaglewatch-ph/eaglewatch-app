// app/dashboard/admin/anomalies/misfiled-guards/ReassignMisfiledDialog.tsx
'use client'

import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached } from '@/lib/ui/safe-refresh'
import { hasFailedApplyGroup } from '@/lib/employees/bulk-movements'
import { reassignMisfiledGuards } from './actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const CONFIRM_THRESHOLD = 25

type Props = {
  open: boolean
  guardIds: string[]
  /** called after a returned ok result (for the undo toast). The parent owns the repaint (one safe refresh, awaited: the dialog stays busy until it settles). */
  onApplied: (result: Extract<BulkResult, { ok: true }>) => void | Promise<void>
  /** a recovery refresh is due (a returned error found one owed, or the action rejected): the PARENT repaints once, safely (h34). It must be the
   *  parent's useSafeRefresh: this dialog unmounts on Done / Cancel / Escape, which would drop a pending probe and its armed online retry. */
  onRefused: () => void
  onCancel: () => void
}

export default function ReassignMisfiledDialog({ open, guardIds, onApplied, onRefused, onCancel }: Props) {
  const [reason, setReason] = useState('')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [result, setResult] = useState<Extract<BulkResult, { ok: true }> | null>(null)

  const count = guardIds.length
  const needsTyped = count > CONFIRM_THRESHOLD

  useEffect(() => {
    if (!open) return
    setReason(''); setTyped(''); setBusy(false); setErr(null); setResult(null)
  }, [open])

  const typedOk = !needsTyped || typed.trim() === String(count)
  const canApply = !busy && count > 0 && typedOk

  async function handleApply() {
    if (!canApply) return
    setBusy(true); setErr(null)
    // The parent's onApplied owns the success refresh (one render per click). A returned { ok:false } wrote nothing
    // (gate / rate limit / cap, all before the per-store RPC loop). A failed RPC group does NOT come back as ok:false: it is an
    // ok:true whose skipped[] carries the fixed text next to any partial successes (see hasFailedApplyGroup); then this dialog
    // files the breadcrumb and the parent's onApplied runs the ONE safe refresh (the dialog may be closed before the probe answers).
    // A REJECTION can follow committed groups (a later group's verify re-read throws), and then onApplied never runs:
    // the parent repaints once (onRefused; no noteServerReached: the server did not answer).
    let repaint = false
    try {
      const r: BulkResult = await reassignMisfiledGuards({ guardIds, reason: reason.trim() || null })
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier
      // rejected apply is stale. `owed`: that earlier apply may have committed and nothing has repainted since.
      const owed = noteServerReached()
      if (!r.ok) {
        setErr(r.error)
        if (owed) onRefused() // a returned error revalidated nothing: run the owed recovery refresh
        return
      }
      setResult(r)
      if (hasFailedApplyGroup(r)) addBreadcrumbLazy('action.rejected', 'anomalies-misfiled:reassign')
      await onApplied(r) // undo toast + clear selection + the one refresh (covers any owed recovery); keep dialog open to show any skip list
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'anomalies-misfiled:reassign')
      setErr(actionFailureText(e, 'Reassign failed — check your connection and try again. Some guards may already be reassigned.'))
      if (!isSignedOutRejection(e)) repaint = true
    } finally {
      if (repaint) onRefused()
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onCancel() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {result ? 'Reassignment done' : `Reassign ${count} guard${count === 1 ? '' : 's'} to their actual store`}
          </DialogTitle>
          <DialogDescription>
            {result
              ? `Reassigned ${result.applied ?? 0}${result.warnings ? ` · ${result.warnings.length} need review` : ''}${result.skipped ? ` · ${result.skipped.length} skipped` : ''}.`
              : 'Files an Assignment Order per guard → the store they actually cover (from their recent sound-offs), effective today. Their home assignment updates to match.'}
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-3">
            {result.warnings && result.warnings.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
                <p className="font-medium mb-1">Needs review — home did not change ({result.warnings.length}):</p>
                <ul className="list-disc pl-5 space-y-0.5 max-h-48 overflow-auto">
                  {result.warnings.map((w) => (
                    <li key={w.id}>{w.label ?? w.id} — {w.reason}</li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-red-700">
                  An Assignment Order was filed for these guards, but their record still points to the old store
                  (a permissions rule may have blocked the move). Use Undo on the toast to remove the created
                  orders, or move them individually from their profile.
                </p>
              </div>
            )}
            {result.skipped && result.skipped.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                <p className="font-medium mb-1">Skipped ({result.skipped.length}):</p>
                <ul className="list-disc pl-5 space-y-0.5 max-h-48 overflow-auto">
                  {result.skipped.map((s) => (
                    <li key={s.id}>{s.label ?? s.id} — {s.reason}</li>
                  ))}
                </ul>
              </div>
            )}
            {(!result.warnings || result.warnings.length === 0) && (!result.skipped || result.skipped.length === 0) && (
              <p className="text-sm text-emerald-700">All selected guards reassigned to their actual store.</p>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor="misfiled-reason" className="text-sm font-medium">Reason (optional)</label>
              <Textarea id="misfiled-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional — applies to every Assignment Order" />
            </div>

            {needsTyped && (
              <div className="space-y-1.5">
                <label htmlFor="misfiled-typed" className="text-sm font-medium">Type <strong>{count}</strong> to confirm</label>
                <Input id="misfiled-typed" inputMode="numeric" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={`Type ${count} to confirm`} className={TAP_MD} />
              </div>
            )}

            {err && <p className="text-sm text-red-600">{err}</p>}
            <p className="text-xs text-gray-500">
              Only reassign guards genuinely transferred to their new store. Guards still on temporary cover should be
              left as-is. Guards already moved, with a duplicate, or with a blocking tag are skipped and listed after applying.
            </p>
          </div>
        )}

        <DialogFooter>
          {result ? (
            <Button type="button" className={TAP_MD} onClick={onCancel}>Done</Button>
          ) : (
            <>
              <Button type="button" variant="outline" className={TAP_MD} onClick={onCancel} disabled={busy}>Cancel</Button>
              <Button type="button" className={TAP_MD} onClick={handleApply} disabled={!canApply}>
                {busy ? 'Reassigning…' : `Reassign ${count}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
