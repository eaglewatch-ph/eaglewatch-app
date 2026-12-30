'use client'

// Asks for a store's termination date (its last day served). Presentational: the parent runs the server call and
// passes busy/error back. `today` is the PHT day from the parent's useToday().

import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { TAP_MD } from '@/lib/ui/tap-target'
import { TERMINATION_COPY, validateTerminationDate } from '@/lib/detachments/termination'
import CloseStoreWarning from '@/components/admin/clients/CloseStoreWarning'

type Props = {
  open: boolean
  storeLabel: string
  /** The store being terminated: shows what is still happening there. */
  storeId?: string
  startDate?: string | null
  today: string
  busy?: boolean
  error?: string | null
  onConfirm: (endDate: string) => void
  onCancel: () => void
}

export default function TerminationDateDialog({ open, storeLabel, storeId, startDate, today, busy = false, error, onConfirm, onCancel }: Props) {
  const [value, setValue] = useState(today)
  // Reset only when the dialog opens (not when `today` ticks over while it is open and the user is mid-edit).
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) setValue(today)
    wasOpen.current = open
  }, [open, today])
  const problem = validateTerminationDate(value, { today, startDate })
  const shown = !value ? TERMINATION_COPY.needDate : problem
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onCancel() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Terminate {storeLabel}</DialogTitle>
          <DialogDescription>The termination date is the store&apos;s last day served.</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <label htmlFor="termination-date" className="text-sm font-medium">Termination date</label>
          <Input id="termination-date" type="date" value={value} max={today} min={startDate ?? undefined}
            onChange={(e) => setValue(e.target.value)} className={TAP_MD}
            aria-invalid={!!problem} aria-describedby={shown ? 'termination-date-problem' : undefined} />
          {shown && <p id="termination-date-problem" role="alert" className="text-xs text-red-600">{shown}</p>}
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
          {open && storeId && <CloseStoreWarning stores={{ mode: 'ids', ids: [storeId] }} endDate={value} today={today} />}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel} disabled={busy} className={TAP_MD}>Cancel</Button>
          <Button type="button" onClick={() => onConfirm(value)} disabled={busy || !!problem} className={TAP_MD}>Terminate</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
