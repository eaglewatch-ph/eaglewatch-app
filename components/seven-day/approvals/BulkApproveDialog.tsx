'use client'

// The one confirm of a bulk approve: every case by guard, site and dates under its reason, so identical reasons are read once.
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { CLIENT_LABELS } from '../helpers'
import { plural, reasonLines, siteNames, type BulkItem } from './model'

function byReason(items: readonly BulkItem[]): { reason: string; items: BulkItem[] }[] {
  const groups = new Map<string, BulkItem[]>()
  for (const item of items) {
    const reason = reasonLines(item.days).map((r) => r.text).join('; ') || 'No reason on file'
    const list = groups.get(reason)
    if (list) list.push(item)
    else groups.set(reason, [item])
  }
  return [...groups].map(([reason, list]) => ({ reason, items: list }))
}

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
      <div className="max-h-[45dvh] min-w-0 space-y-3 overflow-y-auto text-sm">
        {byReason(items).map((group) => (
          <div key={group.reason} className="space-y-1">
            <p className="break-words font-medium">{group.items.length > 1 ? `${group.items.length} cases, same reason: ` : 'Reason: '}{group.reason}</p>
            <ul className="space-y-1">
              {group.items.map((item) => (
                <li key={item.caseKey} className="break-words rounded-md border p-2">
                  <span className="font-medium">{item.guardName}</span> · {CLIENT_LABELS[item.client]} · {siteNames(item.days)}
                  <span className="flex flex-wrap gap-x-2 text-muted-foreground">{item.days.map((d) => <PhtDate key={d.id} ymd={d.work_date} />)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </ConfirmActionDialog>
  )
}
