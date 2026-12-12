import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { PhtDate } from '@/components/datetime/PhtDate'
import { getSaSignedDmcDue } from '@/lib/dashboard/role-home/fetchers/sa/signed-dmc-due'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

// The signed DMC copies the SA's stores still owe (#3243). Same list as the admin Unsigned DMC tab, narrowed to the SA's own stores.
export default async function SignedDmcDueCard({ ctx }: { ctx: RoleHomeContext }) {
  const preview = Boolean(ctx.previewEmployeeId) || Boolean(ctx.sa?.viewerIsAdmin)
  const result = await getSaSignedDmcDue(await createClient(), { preview })

  // A failed read (or an admin previewing another SA, whose scope this card cannot read) is unknown, never "All signed": same shell as the payroll card's unavailable state.
  if (result.unavailable) {
    return (
      <CardShell cardKey="sa-signed-dmc-due" title="Signed DMCs due" subtitle="your stores" heroNum="—" severity="warn">
        <p className="text-sm text-amber-700 py-1">
          {preview
            ? <>Not available for an admin view (the scope is the viewer's, not the Security Assistant's) — this is not a zero.</>
            : <>Couldn&apos;t load your signed DMCs — this is not a zero. Open the DMC page of your client.</>}
        </p>
      </CardShell>
    )
  }

  const { count, overdueCount, nearestDueDate, clients } = result
  return (
    <CardShell
      cardKey="sa-signed-dmc-due"
      title="Signed DMCs due"
      subtitle="your stores"
      heroNum={count}
      severity={overdueCount > 0 ? 'danger' : count > 0 ? 'warn' : 'ok'}
    >
      {count === 0 ? (
        <p className="text-sm text-muted-foreground py-1">All signed — nothing is waiting for a signed copy.</p>
      ) : (
        <>
          <p className={`text-sm py-1 ${overdueCount > 0 ? 'text-rose-700' : 'text-muted-foreground'}`}>
            {overdueCount > 0 ? `${overdueCount} past the due date. ` : ''}
            {nearestDueDate ? <>{overdueCount > 0 ? 'Oldest due ' : 'Next due '}<PhtDate ymd={nearestDueDate} />.</> : null}
          </p>
          <ul className="space-y-1 py-1">
            {clients.map((c) => (
              <li key={c.clientName} className="text-sm">
                {c.href ? (
                  <Link href={c.href} className={`inline-flex items-center font-medium underline hover:text-foreground ${TAP_ALWAYS}`}>
                    {c.clientName}: {c.count} to attach →
                  </Link>
                ) : (
                  <span>{c.clientName}: {c.count} to attach</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </CardShell>
  )
}
