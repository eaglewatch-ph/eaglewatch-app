import Link from 'next/link'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { AccountEditHistoryEntry, EditHistoryEntry } from '@/lib/employees/edit-history-pure'

/** What the list renders: an Edit history entry, or a by-account entry (Manage Users sheet), which also names the employee it changed
 *  and has no editor line when the account itself made the edit. */
export type EditHistoryListEntry = EditHistoryEntry | AccountEditHistoryEntry

/** Where an employee's edit history is: the Edit history panel of the profile's Overview tab (the `edit-history` anchor opens it). */
export const employeeEditHistoryHref = (employeeId: string) => `/dashboard/admin/human-resources/employees/${employeeId}#edit-history`

/** One entry per recorded change: when, who, and each field's old -> new value (withheld fields only say "changed"). Also used
 *  by the client "Show older" lists, so it takes plain data and imports nothing server-only. */
export default function EditHistoryEntryList({ entries }: { entries: readonly EditHistoryListEntry[] }) {
  return (
    <ul className="divide-y divide-border text-xs">
      {entries.map((e) => (
        <li key={e.id} className="px-4 py-2 grid grid-cols-1 sm:grid-cols-[160px_1fr] gap-x-3 gap-y-1">
          <span className="text-muted-foreground">
            <PhtDateTime value={e.changedAt} preset="medium" />
          </span>
          <div className="min-w-0">
            {'employeeId' in e && (
              <div className="text-foreground font-medium break-words">
                {e.employeeName ? (
                  <Link href={employeeEditHistoryHref(e.employeeId)} className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}>{e.employeeName}</Link>
                ) : (
                  'Deleted employee'
                )}
              </div>
            )}
            {e.editor && <div className="text-foreground font-medium break-words">{e.editor}</div>}
            {e.op === 'insert' && <div className="text-muted-foreground">Record created</div>}
            {e.op === 'delete' && <div className="text-muted-foreground">Record deleted</div>}
            {e.changes.length > 0 && (
              <ul className="mt-0.5 space-y-0.5 text-muted-foreground">
                {e.changes.map((c) => (
                  <li key={c.field} className="break-words">
                    <span className="font-semibold text-muted-foreground">{c.label}</span>{' '}
                    <span className={c.withheld ? 'italic text-muted-foreground' : undefined}>{c.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </li>
      ))}
    </ul>
  )
}
