'use client'

// HR "Mark hard copy received": the date defaults to the SERVER's PHT day (prop, never the clock: invariant #5) and cannot be later;
// an optional note (<= 200 chars). The lane follows R9-3: a pending renewal is the default ("For the renewal submitted ... -- pending")
// and the current document stays switchable. The write is a compare-and-swap on the lane's generation / submission plus the receipt the
// row showed. The action revalidates the pages on success (h21), so success never refreshes; a stale answer refreshes once.

import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { recordHardCopy } from '@/lib/doc201/copy-actions'
import { buildLaneOptions, defaultLane } from '@/lib/doc201/promise-lanes'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

export type ReceiptDialogTarget = { guardName: string; docLabel: string; rows: CopyStatusRow[]; submittedAt?: Record<string, string | null> }

export default function HardCopyReceiptDialog({ target, today, onClose }: { target: ReceiptDialogTarget | null; today: string; onClose: () => void }) {
  const safeRefresh = useSafeRefresh()
  // A failed save leaves the dialog open with the typed date / note, so the recovery refresh is owed to the CLOSE (fresh props must not wipe
  // the open form). `skipIf` is read live when the probe settles; the owed flag clears only when a refresh actually ran.
  const openRef = useRef(!!target)
  const owedRef = useRef(false)
  useEffect(() => {
    openRef.current = !!target
    if (target || !owedRef.current) return
    void safeRefresh({ skipIf: () => openRef.current, onRefreshed: () => { owedRef.current = false } })
  }, [target, safeRefresh])
  // The host may unmount this dialog while a refresh is still owed (a literal `open`, a parent that stops rendering it). This cleanup runs after
  // useSafeRefresh's own (declared earlier), so the call lands on the unmounted instance and is handed to the settler instead of being lost.
  useEffect(() => () => { if (owedRef.current) void safeRefresh() }, [safeRefresh])
  const [laneIdx, setLaneIdx] = useState(0)
  const [date, setDate] = useState(today)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const lanes = useMemo(() => (target ? buildLaneOptions(target.rows, target.submittedAt ?? {}) : []), [target])

  useEffect(() => { if (target) { setLaneIdx(0); setDate(today); setNote(''); setBusy(false); setError(null) } }, [target, today])

  const lane = lanes[laneIdx] ?? defaultLane(lanes)
  const row = target && lane ? target.rows.find((r) => r.lane === lane.lane && r.lane_state === 'active') ?? null : null
  const invalid = !date || date > today

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!target || !lane || !row || busy || invalid) return
    setBusy(true); setError(null)
    try {
      const res = await recordHardCopy({
        employeeId: row.employee_id, docKey: row.doc_key, action: 'received', receivedOn: date, note: note.trim() || null,
        expectedReceiptId: row.hard_receipt_id,
        ...(lane.target.kind === 'pending' ? { forSubmissionId: lane.target.submissionId } : { expectedGeneration: lane.target.expectedGeneration }),
      })
      // The server answered (ok or a returned error): drop a stale connection-lost toast. An ok revalidated the pages, so only a returned error can owe a refresh.
      const refreshOwed = noteServerReached()
      if ('error' in res) {
        setError(res.error); setBusy(false)
        if (res.stale || res.uncertain) { void safeRefresh(); owedRef.current = false }   // nothing was revalidated on these paths; busy is already clear, so nothing is awaited
        else if (refreshOwed) owedRef.current = true   // owed to the close
        return
      }
      owedRef.current = false   // the action revalidated, which covers a refresh an earlier rejected save owed
      toast.success('Hard copy recorded.')
      setBusy(false); onClose()
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'doc201:record-hard-copy')
      setError(actionFailureText(e, maybeDoneText('Record', 'recorded'))); setBusy(false)
      if (!isSignedOutRejection(e)) owedRef.current = true   // the write may have landed: repaint when the dialog closes (a signed-out rejection wrote nothing, and the repaint would redirect to /login)
    }
  }

  return (
    <Dialog open={!!target} onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Mark hard copy received</DialogTitle>
          <DialogDescription>{target ? `${target.docLabel} — ${target.guardName}` : ''}</DialogDescription>
        </DialogHeader>
        {target && (
          <form onSubmit={onSubmit} className="space-y-4">
            {lanes.length > 1 && (
              <fieldset className="space-y-1">
                <legend className="text-sm font-medium leading-none">For which document?</legend>
                {lanes.map((l, i) => (
                  <label key={l.lane} className="flex min-h-[44px] items-center gap-2 text-sm sm:min-h-0 cursor-pointer">
                    <input type="radio" name="receipt-lane" className="h-4 w-4 shrink-0" checked={laneIdx === i} onChange={() => setLaneIdx(i)} disabled={busy} />
                    <span>{l.label}</span>
                  </label>
                ))}
              </fieldset>
            )}
            {lanes.length === 1 && <p className="text-sm text-gray-600">{lanes[0].label}</p>}
            <div className="space-y-1.5">
              <Label htmlFor="receipt-date">Date received</Label>
              <Input id="receipt-date" type="date" required max={today} value={date} disabled={busy}
                onChange={(e) => setDate(e.target.value)} className="text-base sm:text-sm min-h-[44px] sm:min-h-0" />
              {date > today && <p className="text-xs text-red-600" role="alert">The received date cannot be in the future.</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="receipt-note">Note (optional)</Label>
              <Input id="receipt-note" maxLength={200} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)}
                className="text-base sm:text-sm min-h-[44px] sm:min-h-0" />
            </div>
            {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={busy || invalid || !row}>{busy ? 'Saving…' : 'Mark received'}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
