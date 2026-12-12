'use client'

// Bulk remove — take away several recorded arrivals at once (e.g. a bulk relay
// logged against the wrong shift). Same shape as BulkRecordArrivalModal (shared Dialog);
// calls the bulk void action, which loops the single void path so every per-row authz
// check + audit row is reused. A reason is mandatory (matches the single-row remove).

import { useEffect, useRef, useState } from 'react'
import { voidDeploymentSoundoffBulk } from '@/lib/deployment-soundoff/record'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'

type Props = {
  open: boolean
  onClose: () => void
  /** deployment_soundoff ids (the explicitSoundoffId of each selected row). */
  soundoffIds: string[]
  // Required: the bulk void action never revalidates, so the caller must
  // router.refresh() here to drop the voided arrivals.
  onDone: (result: { voided: number; failed: number }) => void
}

export default function BulkVoidArrivalModal({ open, onClose, soundoffIds, onDone }: Props) {
  // The button that opened this dialog. Radix returns focus only to a registered DialogTrigger and there is none here.
  const openerRef = useRef<HTMLElement | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const count = soundoffIds.length

  useEffect(() => {
    if (open) {
      setReason('')
      setError(null)
      setBusy(false)
    }
  }, [open])

  async function submit() {
    if (busy) return
    const trimmed = reason.trim()
    if (!trimmed) {
      setError('A reason is required to remove an arrival record.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await voidDeploymentSoundoffBulk({ ids: soundoffIds, reason: trimmed })
      if ('error' in res) {
        setError(res.error)
        return
      }
      if (res.failed > 0) {
        setError(
          `Removed ${res.voided}, ${res.failed} failed${res.errors.length ? `: ${res.errors.join('; ')}` : ''}.`,
        )
        onDone({ voided: res.voided, failed: res.failed })
        return
      }
      onDone({ voided: res.voided, failed: res.failed })
      onClose()
    } catch (err) {
      // A signed-out rejection (the middleware's 401) gets the signed-out note; anything else the fixed sentence.
      setError(actionFailureText(err, 'Something went wrong. Please try again.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent
        className="sm:max-w-md"
        showCloseButton={false} // the footer already has Cancel / Close
        onInteractOutside={(e) => { if (busy) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (busy) e.preventDefault() }}
        onOpenAutoFocus={() => { openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
        onCloseAutoFocus={(e) => {
          // Put focus back on the opener unless it left the page (a filed row or a cleared bulk bar removes it).
          const opener = openerRef.current
          if (opener?.isConnected) { e.preventDefault(); opener.focus() }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Remove arrival record — <span className="font-bold">{count}</span> {count === 1 ? 'record' : 'records'}
          </DialogTitle>
          <DialogDescription>
            Removes the selected arrival records. The guards go back to waiting or overdue unless something else shows they
            arrived. The same reason is logged for each. This is logged and cannot be undone in bulk.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label htmlFor="bulk-void-arrival-reason">
            Reason for removing <span className="text-danger-fg">*</span>
          </Label>
          <Input
            id="bulk-void-arrival-reason"
            type="text"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            placeholder="e.g. recorded against the wrong shift"
            className={TAP_MD}
            disabled={busy}
          />
        </div>

        {error && <p role="alert" className="rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" className={TAP_MD} onClick={submit} disabled={busy || !reason.trim()}>
            {busy ? 'Removing…' : `Remove arrival record (${count})`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
