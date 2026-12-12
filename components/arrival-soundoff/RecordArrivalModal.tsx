// components/arrival-soundoff/RecordArrivalModal.tsx
'use client'

// Client modal for the RELAYED arrival capture (admin / supervisor attesting,
// from a call or text, that a guard reported to post). NO GPS — relayed capture
// is an attestation, not a verified self-file. Calls the recordDeploymentSoundoff
// server action (the single shared write path); the action derives role/method
// server-side from the caller, so this component never sends a role/method.
//
// The shared Dialog (Radix) owns Escape, backdrop click, scroll lock and the focus trap; the opener gets focus back via onCloseAutoFocus;
// dismissal is blocked while a request is in flight.

import { useEffect, useRef, useState } from 'react'
import { recordDeploymentSoundoff } from '@/lib/deployment-soundoff/record'
import { phtNowLocal, phtLocalToIso } from '@/lib/deployment-soundoff/pill'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD } from '@/lib/ui/tap-target'
import { alreadyRecordedMessage } from '@/lib/deployment-soundoff/already-recorded'
import { actionFailureText } from '@/lib/ui/failure-text'

type Props = {
  open: boolean
  onClose: () => void
  movementId: string
  guardName: string
  defaultShiftLabel?: string
  // Required: the record action does not revalidate for this modal, so the
  // caller must router.refresh() here to show the new arrival.
  onRecorded: () => void
}

export default function RecordArrivalModal({
  open,
  onClose,
  movementId,
  guardName,
  defaultShiftLabel,
  onRecorded,
}: Props) {
  // The button that opened this dialog. Radix returns focus only to a registered DialogTrigger and there is none here.
  const openerRef = useRef<HTMLElement | null>(null)
  const [soundedOffAt, setSoundedOffAt] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Set when the AO already had an arrival: nothing new was saved, so the
  // modal stays open to say so (and Record is disabled).
  const [notice, setNotice] = useState<string | null>(null)

  // Reset + seed the datetime-local to PHT-now each time the modal opens.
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
    try {
      const res = await recordDeploymentSoundoff({
        movementId,
        soundedOffAt: iso,
        note: note.trim() || undefined,
        revalidate: false, // onRecorded router.refresh()es
      })
      if ('error' in res && res.error) {
        setError(res.error)
        return
      }
      onRecorded()
      if ('ok' in res && res.ok && res.data.alreadyRecorded) {
        setNotice(`${alreadyRecordedMessage(res.data.alreadyRecorded)} Nothing new was saved.`)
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
            Record arrival — <span className="font-bold">{guardName}</span>
          </DialogTitle>
          <DialogDescription>
            You are confirming, from a call or text, that this guard reported to post
            {defaultShiftLabel ? ` for the ${defaultShiftLabel} shift` : ''}.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label htmlFor="record-arrival-time">
            Arrival time <span className="font-normal text-muted-foreground">(PHT)</span>
          </Label>
          <Input
            id="record-arrival-time"
            type="datetime-local"
            value={soundedOffAt}
            onChange={(e) => setSoundedOffAt(e.currentTarget.value)}
            className={TAP_MD}
            disabled={busy}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="record-arrival-note">
            Note <span className="font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Textarea
            id="record-arrival-note"
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
            className={TAP_MD}
            rows={3}
            placeholder="e.g. Confirmed via text at 06:05; on post."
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
            {busy ? 'Recording…' : 'Record arrival'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
