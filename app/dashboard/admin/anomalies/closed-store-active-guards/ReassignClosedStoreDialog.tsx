// app/dashboard/admin/anomalies/closed-store-active-guards/ReassignClosedStoreDialog.tsx
'use client'

import { useEffect, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { todayPHT } from '@/lib/datetime/pht'
import { coverageStatus } from '@/lib/detachments/coverage'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached } from '@/lib/ui/safe-refresh'
import { BULK_APPLY_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'
import { bulkReassignClosedStoreGuards, getReassignTargetCoverage } from './actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const CONFIRM_THRESHOLD = 25

type Props = {
  open: boolean
  guardIds: string[]
  /** called after a successful apply, with the result (for the undo toast). */
  onApplied: (result: Extract<BulkResult, { ok: true }>) => void | Promise<void>
  /** a recovery refresh is due (the RPC refused with the fixed reload text, the action rejected, or a returned error found one owed): the PARENT
   *  repaints once, safely (h34). It must be the parent's useSafeRefresh: this dialog unmounts on Done / Cancel / Escape, which would drop a pending probe
   *  and its armed online retry. */
  onRefused: () => void
  onCancel: () => void
}

export default function ReassignClosedStoreDialog({ open, guardIds, onApplied, onRefused, onCancel }: Props) {
  const [detId, setDetId] = useState('')
  const [detName, setDetName] = useState('')
  // clock-render-ok: parent mounts only after a click sets dialogIds (ClosedStoreReassignList.tsx) — never during SSR/first hydration.
  const [effectiveDate, setEffectiveDate] = useState(todayPHT())
  const [reason, setReason] = useState('')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [cov, setCov] = useState<{ authorized: number; onDuty: number; pooledWith: string | null } | null>(null)
  const [covLoading, setCovLoading] = useState(false)
  const [result, setResult] = useState<Extract<BulkResult, { ok: true }> | null>(null)

  const count = guardIds.length
  const needsTyped = count > CONFIRM_THRESHOLD

  // Reset on (re)open.
  useEffect(() => {
    if (!open) return
    setDetId(''); setDetName(''); setEffectiveDate(todayPHT()); setReason('')
    setTyped(''); setBusy(false); setErr(null); setCov(null); setResult(null)
  }, [open])

  // Fetch target coverage whenever the picked detachment changes.
  useEffect(() => {
    if (!detId) { setCov(null); return }
    let cancelled = false
    setCovLoading(true)
    getReassignTargetCoverage(detId)
      .then((c) => { if (!cancelled) setCov(c) })
      .catch(() => { if (!cancelled) setCov(null) })
      .finally(() => { if (!cancelled) setCovLoading(false) })
    return () => { cancelled = true }
  }, [detId])

  const typedOk = !needsTyped || typed.trim() === String(count)
  const canApply = !busy && count > 0 && !!detId && !!effectiveDate && typedOk

  // Projected coverage badge text once a target is picked.
  let covText: string | null = null
  if (detId && !covLoading) {
    if (!cov) covText = 'No IDOF set for this site — coverage not tracked.'
    else {
      const projected = coverageStatus(cov.authorized, cov.onDuty + count)
      const prefix = cov.pooledWith ? `Pooled with ${cov.pooledWith} — ` : ''
      covText = projected.state === 'covered'
        ? `${prefix}After reassign: ✓ Covered (${cov.onDuty + count}/${cov.authorized} on duty)`
        : `${prefix}After reassign: still short −${projected.gap} GDS (${cov.onDuty + count}/${cov.authorized} on duty)`
    }
  }

  async function handleApply() {
    if (!canApply) return
    setBusy(true); setErr(null)
    // The parent's onApplied owns the success refresh (one render per click). A returned
    // failure wrote nothing (every { ok:false } precedes, or is, the atomic RPC), so no repaint.
    // A REJECTION can follow a committed write (the post-apply verify re-read throws), and then
    // onApplied never runs: the parent repaints once (onRefused).
    let repaint = false
    try {
      const r: BulkResult = await bulkReassignClosedStoreGuards({ guardIds, detachmentId: detId, effectiveDate, reason: reason.trim() || null })
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier
      // rejected apply is stale (h34). `owed`: that earlier apply may have committed and nothing has repainted since.
      const owed = noteServerReached()
      if (!r.ok) {
        setErr(r.error)
        // The RPC refused (a guard changed mid-call, or any other failure; nothing was written): the fixed text says "reload", so repaint once, safely.
        if (r.error === BULK_APPLY_FAILED_MESSAGE) {
          addBreadcrumbLazy('action.rejected', 'anomalies-closed-store:reassign')
          onRefused()
        } else if (owed) {
          onRefused() // a returned error revalidated nothing: run the owed recovery refresh
        }
        return
      }
      setResult(r)
      await onApplied(r) // fire undo toast + refresh; keep dialog open to show the skip list
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'anomalies-closed-store:reassign')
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
            {result ? 'Reassignment done' : `Reassign ${count} guard${count === 1 ? '' : 's'} to an active detachment`}
          </DialogTitle>
          <DialogDescription>
            {result
              ? `Reassigned ${result.applied ?? 0}${result.warnings ? ` · ${result.warnings.length} need review` : ''}${result.skipped ? ` · ${result.skipped.length} skipped` : ''}.`
              : `Files an Assignment Order per guard → the chosen detachment, status → On Duty.`}
          </DialogDescription>
        </DialogHeader>

        {result ? (
          <div className="space-y-3">
            {result.warnings && result.warnings.length > 0 && (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
                <p className="font-medium mb-1">Needs review — detachment did not change ({result.warnings.length}):</p>
                <ul className="list-disc pl-5 space-y-0.5 max-h-48 overflow-auto">
                  {result.warnings.map((w) => (
                    <li key={w.id}>{w.label ?? w.id} — {w.reason}</li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-red-700">
                  An Assignment Order was filed for these guards, but their record still points to the old
                  detachment (a permissions rule may have blocked the move). Use Undo on the toast to remove the
                  created orders, or move them individually from their profile.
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
              <p className="text-sm text-emerald-700">All selected guards reassigned.</p>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Target detachment (active only)</label>
              <DetachmentPicker
                name="reassign_target"
                recentKey="reassign-closed-store"
                placeholder="Search active detachment by name…"
                onChange={(d) => { setDetId(d?.id ?? ''); setDetName(d?.name ?? '') }}
              />
              {covText && (
                <p className={`text-xs ${cov && coverageStatus(cov.authorized, cov.onDuty + count).state === 'covered' ? 'text-emerald-600' : 'text-amber-600'}`}>
                  {covText}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="reassign-eff" className="text-sm font-medium">Effective date</label>
              <Input id="reassign-eff" type="date" value={effectiveDate} onChange={(e) => setEffectiveDate(e.target.value)} className={TAP_MD} />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="reassign-reason" className="text-sm font-medium">Reason (optional)</label>
              <Textarea id="reassign-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional — applies to every guard" />
            </div>

            {needsTyped && (
              <div className="space-y-1.5">
                <label htmlFor="reassign-typed" className="text-sm font-medium">Type <strong>{count}</strong> to confirm</label>
                <Input id="reassign-typed" inputMode="numeric" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={`Type ${count} to confirm`} className={TAP_MD} />
              </div>
            )}

            {err && <p className="text-sm text-red-600">{err}</p>}
            <p className="text-xs text-gray-500">Guards already reassigned, with a duplicate, or with a blocking non-conforming tag are skipped and listed after applying.</p>
          </div>
        )}

        <DialogFooter>
          {result ? (
            <Button type="button" className={TAP_MD} onClick={onCancel}>Done</Button>
          ) : (
            <>
              <Button type="button" variant="outline" className={TAP_MD} onClick={onCancel} disabled={busy}>Cancel</Button>
              <Button type="button" className={TAP_MD} onClick={handleApply} disabled={!canApply}>
                {busy ? 'Reassigning…' : `Reassign${detName ? ` to ${detName}` : ''}`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
