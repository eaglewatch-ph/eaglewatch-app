// The cases of a bulk confirm: every case by guard, site and dates under its reason, so identical reasons are read once.
import { PhtDate } from '@/components/datetime/PhtDate'
import { cn } from '@/lib/utils'
import { CLIENT_LABELS } from '../helpers'
import { reasonLines, siteNames, type BulkItem } from './model'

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

export function BulkCaseList({ items, className }: {
  items: readonly BulkItem[]
  /** How tall the list may grow before it scrolls. */
  className: string
}) {
  return (
    <div className={cn('min-w-0 space-y-3 overflow-y-auto text-sm', className)}>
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
  )
}
