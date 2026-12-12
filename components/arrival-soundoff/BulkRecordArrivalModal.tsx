'use client'

// Bulk RELAYED arrival capture — attest one arrival time across several selected
// obligations at once (e.g. a supervisor confirming "all my guards reported").
// Same shape as RecordArrivalModal (shared Dialog: Escape, backdrop, focus and scroll lock are
// its job); calls the bulk action, which loops the single-record path so every per-AO authz
// check is reused.

import { useEffect, useRef, useState } from 'react'
import { recordDeploymentSoundoffBulk } from '@/lib/deployment-soundoff/record'
import { phtNowLocal, phtLocalToIso } from '@/lib/deployment-soundoff/pill'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD } from '@/lib/ui/tap-target'
import { bulkArrivalSummary } from '@/lib/deployment-soundoff/already-recorded'
import { actionFailureText } from '@/lib/ui/failure-text'

type Props = {
  open: boolean
  onClose: () => void
  movementIds: string[]
  // Required: the bulk action never revalidates, so the caller must
  // router.refresh() here to show the recorded arrivals.
  onDone: (result: { recorded: number; alreadyRecorded: number; failed: number }) => void
}

export default function BulkRecordArrivalModal({ open, onClose, movementIds, onDone }: Props) {
  // The button that opened this dialog. Radix returns focus only to a registered DialogTrigger and there is none here.
  const openerRef = useRef<HTMLElement | null>(null)
  const [soundedOffAt, setSoundedOffAt] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Some selected AOs already had an arrival (one live arrival per AO).
  const [notice, setNotice] = useState<string | null>(null)
  const count = movementIds.length

  useEffect(() => {
    if (open) {
      setSoundedOffAt(phtNowLocal(Date.now()))
      setNote('')
      setError(null)
      setNotice(null)
      setBusy(false)
    }
  }, [open])

  async function submit() {
    if (busy) return
    const iso = phtLocalToIso(soundedOffAt)
    if (!iso) {
      setError('Enter a valid arrival date and time.')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await recordDeploymentSoundoffBulk({
        movementIds,
        soundedOffAt: iso,
        note: note.trim() || undefined,
      })
      if ('error' in res) {
        setError(res.error)
        return
      }
      const outcome = { recorded: res.recorded, alreadyRecorded: res.alreadyRecorded, failed: res.failed }
      const summary = bulkArrivalSummary({ ...outcome, errors: res.errors })
      // Report every outcome so the list refreshes for the ones that worked.
      onDone(outcome)
      if (!summary.close) {
        if (summary.tone === 'error') setError(summary.text)
        else setNotice(summary.text)
        return
      }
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
            Record arrival — <span className="font-bold">{count}</span> {count === 1 ? 'guard' : 'guards'}
          </DialogTitle>
          <DialogDescription>
            You are confirming, from a call or text, that the selected guards reported to post. The same arrival
            time is recorded for each.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label htmlFor="bulk-record-arrival-time">
            Arrival time <span className="font-normal text-muted-foreground">(PHT)</span>
          </Label>
          <Input
            id="bulk-record-arrival-time"
            type="datetime-local"
            value={soundedOffAt}
            onChange={(e) => setSoundedOffAt(e.currentTarget.value)}
            className={TAP_MD}
            disabled={busy}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="bulk-record-arrival-note">
            Note <span className="font-normal text-muted-foreground">(optional, applied to all)</span>
          </Label>
          <Textarea
            id="bulk-record-arrival-note"
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
            className={TAP_MD}
            rows={3}
            placeholder="e.g. Confirmed via group chat; all on post."
            disabled={busy}
          />
        </div>

        {error && <p role="alert" className="rounded-md bg-danger-bg px-3 py-2 text-sm text-danger-fg">{error}</p>}
        {notice && <p role="status" className="rounded-md bg-info-bg px-3 py-2 text-sm text-info-fg">{notice}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={onClose} disabled={busy}>
            {notice ? 'Close' : 'Cancel'}
          </Button>
          <Button type="button" className={TAP_MD} onClick={submit} disabled={busy || !soundedOffAt || !!notice}>
            {busy ? 'Recording…' : `Record arrival (${count})`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
