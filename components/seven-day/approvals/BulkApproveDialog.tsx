'use client'

// The one confirm of a bulk approve.
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { BulkCaseList } from './BulkCaseList'
import { plural, type BulkItem } from './model'

export function BulkApproveDialog({ items, running, changed, onConfirm, onClose }: {
  items: readonly BulkItem[]
  running: boolean
  changed: boolean
  onConfirm: () => void
  onClose: () => void
}) {
  const days = items.reduce((n, item) => n + item.days.length, 0)
  return (
    <ConfirmActionDialog
      open
      onOpenChange={(o) => { if (!o) onClose() }}
      title={`Approve ${plural(items.length, 'case')}, ${plural(days, 'day')}?`}
      description="The days count as justified. To undo this, another approver reopens each case."
      confirmLabel="Approve"
      pendingLabel="Approving…"
      pending={running}
      confirmDisabled={changed}
      onConfirm={onConfirm}
    >
      {changed && <p role="alert" className="text-sm text-danger-fg">This list changed. Close and check it again.</p>}
      {running && <p role="status" className="text-sm font-medium">Approving {plural(items.length, 'case')}. Keep this page open.</p>}
      <BulkCaseList items={items} className="max-h-[45dvh]" />
    </ConfirmActionDialog>
  )
}
