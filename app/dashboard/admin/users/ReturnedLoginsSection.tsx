import Link from 'next/link'
import { employeeStatusText } from '@/lib/employees'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type ReturnedLogin = {
  employeeId: string
  name: string | null
  guardCode: string | null
  status: string
  detachmentName: string | null
  /** The linked logins that are still off. */
  emails: string[]
}

/** People who are back while a linked login is still off (supervisors, returns from deceased, unconfirmed logins): the button is on their profile. */
export default function ReturnedLoginsSection({ anchorId, rows, canOpenEmployees, unavailable }: { anchorId: string; rows: ReturnedLogin[]; canOpenEmployees: boolean; unavailable: boolean }) {
  // The replaced-logins read failed, so an empty list would read as "nobody".
  if (unavailable) {
    return (
      <section id={anchorId} className="scroll-mt-28 md:scroll-mt-20">
        <h2 className="text-sm font-semibold text-foreground">Back, but login still off</h2>
        <p className="text-xs text-muted-foreground">Could not check which logins are still off. Reload the page.</p>
      </section>
    )
  }
  if (rows.length === 0) return null
  return (
    <section id={anchorId} className="scroll-mt-28 md:scroll-mt-20">
      <h2 className="text-sm font-semibold text-foreground">Back, but login still off ({rows.length})</h2>
      <p className="text-xs text-muted-foreground mb-2">These people are back, but the logins listed here are still off. Turn a login on from the employee profile.</p>
      <ul className="bg-card rounded-xl border border-border divide-y divide-border">
        {rows.map((r) => (
          <li key={r.employeeId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{r.name ?? '(no name)'}</p>
              <p className="text-xs text-muted-foreground">
                {r.guardCode ? `#${r.guardCode} · ` : ''}{employeeStatusText(r.status)} · {r.detachmentName ?? '—'}
              </p>
              <p className="text-xs text-muted-foreground break-all">{r.emails.join(', ')}</p>
            </div>
            {canOpenEmployees && (
              <Link href={`/dashboard/admin/human-resources/employees/${r.employeeId}`} className={cn(TAP_MD, 'inline-flex items-center shrink-0 text-xs text-link hover:underline')}>
                Open employee →
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
