'use client'

// "Payroll list": pick a payroll batch and one of its periods, get an Excel list of the approved 7th-day duty days (no pay maths). The rows are read by a server action
// (all of them, paged); the file is built here. A failure shows fixed words and keeps the dialog open.
import { useRef, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { exportSevenDayPayroll } from '@/lib/seven-day/payroll-actions'
import type { PayrollPickerBatch } from '@/lib/seven-day/payroll-types'
import type { SevenDayClientKind } from '@/lib/seven-day/types'
import { exportRowsToXlsx } from '@/lib/export-xlsx'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'

const SELECT = 'w-full rounded-md border border-border bg-background px-3 py-2 text-sm'

export type PayrollOptions = { batches: PayrollPickerBatch[]; loadError: string | null }

export function PayrollListButton({ clientKind, batches, loadError }: PayrollOptions & { clientKind: SevenDayClientKind }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  return (
    <>
      <Button ref={button} type="button" variant="outline" className={TAP_MD} onClick={() => setOpen(true)}>Payroll list</Button>
      <PayrollListDialog clientKind={clientKind} batches={batches} loadError={loadError} open={open} onOpenChange={setOpen} returnFocus={() => button.current?.focus()} />
    </>
  )
}

export function PayrollListDialog({ clientKind, batches, loadError, open, onOpenChange, returnFocus }: PayrollOptions & {
  clientKind: SevenDayClientKind
  open: boolean
  onOpenChange: (open: boolean) => void
  /** There is no DialogTrigger: whoever opened it takes the focus back. */
  returnFocus: () => void
}) {
  const [batchId, setBatchId] = useState('')
  const [periodId, setPeriodId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const periods = batches.find((b) => b.id === batchId)?.periods ?? []

  async function download() {
    if (busy || !batchId || !periodId) return
    setBusy(true); setError(null)
    try {
      const r = await exportSevenDayPayroll(clientKind, batchId, periodId)
      if ('error' in r) { setError(r.error); return }
      await exportRowsToXlsx(r.data.filename, r.data.sheetName, r.data.headers, r.data.rows)
      onOpenChange(false)
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'seven-day:payroll-export')
      setError(actionFailureText(e, 'Could not build the payroll list. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o) }}>
      <DialogContent onCloseAutoFocus={(e) => { e.preventDefault(); returnFocus() }}>
        <DialogHeader>
          <DialogTitle>Payroll list</DialogTitle>
          <DialogDescription>Approved 7th-day duty days of one payroll batch and period, as an Excel list.</DialogDescription>
        </DialogHeader>
        {loadError ? <p role="alert" className="text-sm text-destructive">{loadError}</p> : batches.length === 0 ? <p className="text-sm text-muted-foreground">No payroll batches for your sites.</p> : (
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="sd-payroll-batch">Batch</Label>
              <select id="sd-payroll-batch" className={SELECT} value={batchId} onChange={(e) => { setBatchId(e.target.value); setPeriodId('') }}>
                <option value="">Choose a batch</option>
                {batches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="sd-payroll-period">Period</Label>
              <select id="sd-payroll-period" className={SELECT} value={periodId} disabled={!batchId} onChange={(e) => setPeriodId(e.target.value)}>
                <option value="">Choose a period</option>
                {periods.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select>
            </div>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => onOpenChange(false)}>Close</Button>
          <Button type="button" className={TAP_MD} disabled={busy || !batchId || !periodId} onClick={download}>{busy ? 'Building…' : 'Download Excel'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
