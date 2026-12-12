'use client'

// Reactivating a store that has a termination date: was the termination a mistake (erase it), or did the store
// reopen on a date (its closed period is kept for the as-of Dashboard)? Presentational, like TerminationDateDialog.

import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addDaysPHT, formatDatePHT } from '@/lib/datetime/pht'
import { validateReopen, type ReopenChoice } from '@/lib/detachments/termination'
import { RadioRow, REOPEN_MISTAKE_LABEL, REOPEN_REOPENED_LABEL } from './reopen-radio'

type Props = {
  open: boolean
  storeLabel: string
  /** The store's termination date; null when several stores are being reactivated. */
  endDate: string | null
  today: string
  busy?: boolean
  error?: string | null
  onConfirm: (choice: ReopenChoice) => void
  onCancel: () => void
}

export default function ReactivateDialog({ open, storeLabel, endDate, today, busy = false, error, onConfirm, onCancel }: Props) {
  const [kind, setKind] = useState<'mistake' | 'reopened' | null>(null)
  const [on, setOn] = useState(today)
  // Reset only when the dialog opens (not when `today` ticks over while it is open and the user is mid-edit).
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open && !wasOpen.current) { setKind(null); setOn(today) }
    wasOpen.current = open
  }, [open, today])
  const choice: ReopenChoice | null = kind === 'mistake' ? { kind: 'mistake' } : kind === 'reopened' ? { kind: 'reopened', on } : null
  // Several stores: each store's own end date is checked by the server; here only "not after today".
  const problem = choice ? validateReopen(choice, { endDate: endDate ?? '0000-01-01', today }) : null
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onCancel() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reactivate {storeLabel}</DialogTitle>
          <DialogDescription>
            {endDate ? `Terminated with last day ${formatDatePHT(endDate)}.` : 'Some of these stores have a termination date.'}
          </DialogDescription>
        </DialogHeader>
        <fieldset className="space-y-2">
          <legend className="sr-only">Why is this store being reactivated?</legend>
          <RadioRow checked={kind === 'mistake'} onSelect={() => setKind('mistake')} label={REOPEN_MISTAKE_LABEL} />
          <RadioRow checked={kind === 'reopened'} onSelect={() => setKind('reopened')} label={REOPEN_REOPENED_LABEL} />
          {kind === 'reopened' && (
            <div className="space-y-1.5 pl-6">
              <label htmlFor="reopened-on" className="text-sm font-medium">Reopened on</label>
              <Input id="reopened-on" type="date" value={on} max={today} min={endDate ? addDaysPHT(endDate, 1) : undefined}
                onChange={(e) => setOn(e.target.value)} className={TAP_MD}
                aria-invalid={!!problem} aria-describedby={problem ? 'reopen-problem' : undefined} />
            </div>
          )}
          {problem && kind && <p id="reopen-problem" role="alert" className="text-xs text-red-600">{problem}</p>}
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        </fieldset>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onCancel} disabled={busy} className={TAP_MD}>Cancel</Button>
          <Button type="button" onClick={() => choice && onConfirm(choice)} disabled={busy || !choice || !!problem} className={TAP_MD}>Reactivate</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
