import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import NonConformingTagForm from '../NonConformingTagForm'
import { createNonConformingTag } from '../actions'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isActiveAccount } from '@/lib/option-lists/active'
import { loadNctLabelOptions } from '../load-label-options'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { isUuid } from '@/lib/uuid'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'

const LIST_HREF = '/dashboard/admin/non-conforming-tags'

// One frame for the three "no form" outcomes below (no guard chosen, guard read failed, guard not found).
function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <PageHeading title="Add Non-Conforming Tag" />
      {children}
    </div>
  )
}

const BackToList = (
  <Button asChild variant="outline" className={TAP_MD}>
    {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
    <Link href={LIST_HREF}>Back to Non-Conforming Tags</Link>
  </Button>
)

const guardNotFound = (
  <Notice>
    <EmptyState kind="nothing-yet" message="We couldn't find that guard. Open the guard's profile and add the tag from there." action={BackToList} />
  </Notice>
)

export const metadata = { title: 'New NC Tag' }


export const dynamic = 'force-dynamic'

export default async function NewNonConformingTagPage({
  searchParams,
}: {
  searchParams: Promise<{ employee?: string }>
}) {
  await requireAdmin()

  // Write-ONLY surface: there is nothing here to read, so a read-only
  // classification gets redirected rather than a form whose Submit always
  // fails. Same shape as expiring-files/import/page.tsx (the #900 ruling c).
  // requireAdmin() above means every viewer is an admin, so bare
  // canEditSection is the right narrowing.
  const access = await getAdminAccess()
  if (!canEditSection(access, 'human-resources')) {
    redirect('/dashboard/admin/non-conforming-tags')
  }

  const { employee } = await searchParams
  // Without a guard there is nothing to tag: say where to start instead of bouncing silently to the list.
  if (!employee) {
    return (
      <Notice>
        <EmptyState kind="nothing-yet" message="To add a tag, open the guard's profile." action={BackToList} />
      </Notice>
    )
  }

  // A malformed id would make the read error out (and offer a Retry that can never work): it is a missing guard.
  if (!isUuid(employee)) return guardNotFound

  const supabase = await createClient()
  const user = await getAuthUser()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [{ data: emp, error: empErr }, { options: labels, degraded: labelsDegraded }, { data: profile }, canEditLabels] = await Promise.all([
    (supabase as any)
      .from('employees')
      .select('id, full_name, guard_code')
      .eq('id', employee)
      .maybeSingle(),
    // Active labels with tag counts, lock flags and the admins' order; a failed read degrades to an empty picker.
    loadNctLabelOptions(),
    user
      ? (supabase as any).from('profiles').select('full_name, email').eq('id', user.id).single()
      : Promise.resolve({ data: null }),
    // The inline label actions run on the service key: the account must be ACTIVE (the HR edit right was checked above).
    isActiveAccount(),
  ])

  // A failed read is not a wrong link: say so (the old redirect hid both).
  if (empErr) {
    console.error('[non-conforming-tags] guard read failed', { code: empErr.code })
    return (
      <Notice>
        <LoadFailedAlert what="the guard" />
      </Notice>
    )
  }
  if (!emp) return guardNotFound

  const taggedByLabel = profile?.full_name ?? profile?.email ?? user?.email ?? ''

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <PageHeading title="Add Non-Conforming Tag" caption={`For ${emp.full_name ?? 'this guard'}${emp.guard_code ? ` (#${emp.guard_code})` : ''}`} />
      <NonConformingTagForm
        action={createNonConformingTag}
        guard={emp as { id: string; full_name: string | null; guard_code: string | null }}
        labels={labels}
        labelsDegraded={labelsDegraded}
        canEditLabels={canEditLabels}
        taggedByLabel={taggedByLabel}
        canEdit
        today={getRequestTodayPHT()}
      />
    </div>
  )
}
