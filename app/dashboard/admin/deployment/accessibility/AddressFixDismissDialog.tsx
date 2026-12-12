'use client'

// Controlled confirm dialog for the "Can't be fixed…" row action on the address-fix list (AddressFixTabClient). Replaces a blocking window.prompt():
// same semantics (note optional, Cancel/Escape/away-click never dismiss the address), but shows which guard is being marked. Rendered ONCE at the
// tab-client level (the page holds which row is pending and passes it down), and closing it closes only this dialog.
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function AddressFixDismissDialog({
  open,
  onOpenChange,
  guardName,
  guardCode,
  pending,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  /** Context for the title/description — null while no row is targeted. */
  guardName: string | null
  guardCode: string | null
  /** The targeted row's write is still running — drives the disabled state. */
  pending: boolean
  onConfirm: (note: string) => void
}) {
  const [note, setNote] = useState('')

  // Reset between openings so a previous row's note never leaks into the next. Keyed on the TARGET too, not just `open`: today Radix's modal overlay
  // makes a row-to-row swap without an intervening close impossible, but that is the overlay's guarantee, not ours.
  useEffect(() => {
    if (open) setNote('')
  }, [open, guardName, guardCode])

  const who = guardName || guardCode || 'this guard'

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!pending) onOpenChange(v) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Mark address as can&rsquo;t be fixed</DialogTitle>
          <DialogDescription>
            Stops HR from re-chasing <span className="font-medium text-foreground">{who}</span>
            {guardCode && guardName ? <span> ({guardCode})</span> : null}
            &rsquo;s home address on this list. You can undo it from the Can&rsquo;t be fixed section.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 pt-2">
          <Label htmlFor="address-fix-dismiss-note">Note <span className="font-normal text-muted-foreground">(optional)</span></Label>
          <Textarea
            id="address-fix-dismiss-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            autoFocus
            disabled={pending}
            placeholder="e.g. rural, no street address exists"
            className="resize-none"
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" className={TAP_MD} disabled={pending} onClick={() => onConfirm(note.trim())}>
            {pending ? 'Marking…' : "Mark can't be fixed"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
