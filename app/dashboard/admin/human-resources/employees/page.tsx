import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { STATUS_GROUPS, STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

export const metadata = { title: 'Employees' }

const FIELD_LABEL = 'mb-1 block text-sm font-medium text-muted-foreground'
const SELECT_CLASS = cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm')

export default async function EmployeesPage() {
  await requireAdmin()
  const supabase = await createClient()

  // Status counts + detachment options are independent — fetch in parallel.
  const [countsRes, officeRes, detRes] = await Promise.all([
    // Service-role client: get_employee_status_counts is SECURITY DEFINER, gates
    // only on is_active_user() (any ACTIVE account, including a guard) and no
    // longer carries the `authenticated` grant. requireAdmin() above is the
    // authorization. The RPC always returned org-wide totals — nothing was
    // RLS-scoped to the caller, so no rows change.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (createAdminClient() as any).rpc('get_employee_status_counts'),
    // The other cohort, for the Office staff entry point below. A second call
    // rather than one unsplit total: every count on this page is the FIELD
    // workforce, and folding head office into them is exactly what the old
    // hard filter existed to prevent. 13 rows — the call is trivial.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (createAdminClient() as any).rpc('get_employee_status_counts', { p_cohort: 'office' }),
    // Detachments for the filter dropdown in the Actions panel
    supabase.from('detachments').select('id, name').order('name'),
  ])

  // A failed read is shown as a failure, never as zero counts / a missing button / an empty picker.
  const countsFailed = Boolean(countsRes.error)
  const officeFailed = Boolean(officeRes.error)
  const detFailed = Boolean(detRes.error)
  if (countsRes.error) console.error('[employees-hub] status counts read failed', { code: countsRes.error.code })
  if (officeRes.error) console.error('[employees-hub] office count read failed', { code: officeRes.error.code })
  if (detRes.error) console.error('[employees-hub] detachments read failed', { code: detRes.error.code })

  const officeTotal = ((officeRes.data ?? []) as Array<{ total: number }>)
    .reduce((sum, r) => sum + Number(r.total), 0)
  const detOptions = detRes.data ?? []

  const counts = new Map<string, number>()
  const nonConfirmingCounts = new Map<string, number>()
  for (const r of (countsRes.data ?? []) as Array<{ status: string; total: number; non_confirming: number }>) {
    counts.set(r.status, r.total)
    if (r.non_confirming > 0) nonConfirmingCounts.set(r.status, r.non_confirming)
  }

  return (
    <div className={cn(WIDE_PAGE, 'space-y-6 py-6')}>
      <PageHeading
        title="Employees"
        action={
          <Button asChild className={TAP_MD}>
            <Link href="/dashboard/admin/human-resources/employees/new" className={TAP_MD}>Add employee</Link>
          </Button>
        }
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Actions come first in the DOM so on phones (below lg) the search form sits above the long headcount list and focus order matches the screen; from lg the grid puts it in the right column. */}
        <Panel title="Actions" className="self-start lg:col-start-3 lg:row-start-1">
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline" className={TAP_MD}>
                <Link href="/dashboard/admin/human-resources/employees/list" className={TAP_MD}>All employees</Link>
              </Button>
              {/* The other cohort. Head-office records used to be filtered
                  out of this masterlist entirely, so this is the only way
                  into them from HR. Hidden only when there are none; a failed
                  count keeps the button (without a number), never hides it. */}
              {(officeFailed || officeTotal > 0) && (
                <Button asChild variant="outline" className={TAP_MD}>
                  <Link href="/dashboard/admin/human-resources/employees/list?cohort=office" className={TAP_MD}>
                    Office staff
                    {!officeFailed && <span className="text-xs font-semibold tabular-nums">({officeTotal})</span>}
                  </Link>
                </Button>
              )}
              <Button asChild variant="outline" className={TAP_MD}>
                <a href="/api/export/employees" className={TAP_MD}>Export employees to Excel</a>
              </Button>
            </div>

            {detFailed && <LoadFailedAlert what="the detachment list" />}

            <form method="get" action="/dashboard/admin/human-resources/employees/list" className="space-y-3">
              <div>
                <label htmlFor="hub-det" className={FIELD_LABEL}>Detachment</label>
                <select id="hub-det" name="det" defaultValue="" className={SELECT_CLASS}>
                  <option value="">All detachments</option>
                  {detOptions.map((d) => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="hub-code" className={FIELD_LABEL}>Guard code</label>
                <Input id="hub-code" name="code" type="text" defaultValue="" placeholder="e.g. 14010" className={TAP_MD} />
              </div>

              <div>
                <label htmlFor="hub-status" className={FIELD_LABEL}>Status</label>
                <select id="hub-status" name="status" defaultValue="" className={SELECT_CLASS}>
                  <option value="">All statuses</option>
                  {(Object.keys(STATUS_LABELS) as EmployeeStatus[]).map((s) => (
                    <option key={s} value={s}>{STATUS_LABELS[s]}</option>
                  ))}
                </select>
              </div>

              <div className="flex gap-2">
                <Input name="q" type="text" defaultValue="" placeholder="Search by name" aria-label="Search by name" className={cn(TAP_MD, 'flex-1')} />
                <Button type="submit" variant="outline" className={TAP_MD}>Search</Button>
              </div>
            </form>
          </div>
        </Panel>

        <Panel title="Current guard count" className="lg:col-span-2 lg:col-start-1 lg:row-start-1">
          {countsFailed ? (
            <LoadFailedAlert what="the headcounts" />
          ) : (
            <div className="space-y-4">
              {STATUS_GROUPS.map((group) => (
                <div key={group.title}>
                  <p className="mb-2 text-sm font-semibold">{group.title}</p>
                  {group.subgroups.map((sub, i) => (
                    <div key={i} className="mb-3 last:mb-0">
                      {sub.label && (
                        <p className="mb-1 text-sm font-medium text-muted-foreground">{sub.label}</p>
                      )}
                      <div className="divide-y rounded border">
                        {sub.statuses.map((status) => {
                          const count = counts.get(status) ?? 0
                          const nc = nonConfirmingCounts.get(status) ?? 0
                          return (
                            <div key={status} className="flex items-center px-3 py-1.5 text-sm">
                              <span className="mr-3 w-14 text-right font-medium tabular-nums text-foreground">
                                {count.toLocaleString()}
                              </span>
                              <Link
                                href={`/dashboard/admin/human-resources/employees/list?status=${status}`}
                                className={cn(TAP_MD, 'inline-flex flex-1 items-center text-link hover:underline')}
                              >
                                {STATUS_LABELS[status]}
                              </Link>
                              {nc > 0 && (
                                <Link
                                  href={`/dashboard/admin/human-resources/employees/list?status=${status}&nc=1`}
                                  className={cn(TAP_MD, 'ml-2 inline-flex items-center text-xs text-link hover:underline')}
                                >
                                  {nc} non-confirming
                                </Link>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </div>
  )
}
