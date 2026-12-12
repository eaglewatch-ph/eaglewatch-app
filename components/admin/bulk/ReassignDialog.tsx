// components/admin/bulk/ReassignDialog.tsx
'use client'

import { useState, useEffect } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type ReassignResult = { detachmentId?: string; saId?: string }

export default function ReassignDialog({
  open,
  count,
  withSa = false,
  onConfirm,
  onClose,
}: {
  open: boolean
  count: number
  withSa?: boolean
  onConfirm: (r: ReassignResult) => Promise<void>
  onClose: () => void
}) {
  const [detId, setDetId] = useState<string | undefined>(undefined)
  const [saId, setSaId] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) {
      setDetId(undefined)
      setSaId(undefined)
    }
  }, [open])

  const canSubmit = !!detId || (withSa && !!saId)

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent className="max-w-md overflow-visible">
        <DialogHeader>
          <DialogTitle>
            Reassign {count} report{count === 1 ? '' : 's'}
          </DialogTitle>
          <DialogDescription>
            Move the selected report{count === 1 ? '' : 's'} to a different detachment
            {withSa ? ' and/or owning SA' : ''}.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Detachment</label>
            {/* components/pickers/DetachmentPicker — onChange gives DetachmentSearchResult | null;
                result.id is the detachment uuid. Default activeOnly:true (operational + single_post). */}
            <DetachmentPicker
              name="reassign_detachment_id"
              onChange={(det) => setDetId(det?.id ?? undefined)}
              recentKey="bulk-reassign"
            />
          </div>

          {withSa && (
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Owning SA (optional)</label>
              {/* searchOpts.employeeTypes=['sa'] narrows to Security Assistants only.
                  onChange gives EmployeeSearchResult | null; result.id is the employee uuid.
                  inlineResults prevents the dropdown from being clipped by DialogContent. */}
              <EmployeePicker
                name="reassign_sa_id"
                searchOpts={{ employeeTypes: ['sa'] }}
                onChange={(emp) => setSaId(emp?.id ?? undefined)}
                inlineResults
                placeholder="Search Security Assistant…"
              />
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy} className={cn(TAP_MD)}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!canSubmit || busy}
            className={cn(TAP_MD)}
            onClick={async () => {
              setBusy(true)
              try {
                await onConfirm({ detachmentId: detId, saId: withSa ? saId : undefined })
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? 'Reassigning…' : 'Reassign'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
