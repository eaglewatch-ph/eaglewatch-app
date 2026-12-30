// Employees with no login: who still has no app account, by detachment, with group invites. An invite link
// creates the login and links it to the record when the person opens it (lib/training/invite-send.ts).
import Link from 'next/link'
import { Download } from 'lucide-react'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import {
  filterNoLoginRows, parseNoLoginFilters, NO_LOGIN_FILTER_KEYS, type NoLoginFilters,
} from '@/lib/employees/no-login'
import { loadNoLogin } from './data'
import { NoLoginList } from './NoLoginList'

export const metadata = { title: 'Employees with no login' }
export const dynamic = 'force-dynamic'

const PER_PAGE = 25
const BASE = '/dashboard/admin/human-resources/employees'

export default async function NoLoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams
  // A repeated key arrives as a list: the first value wins, as in the export route.
  const filters: NoLoginFilters = parseNoLoginFilters((key) => [params[key]].flat()[0])
  const data = await loadNoLogin().catch((e: unknown) => {
    // Only a failed read becomes the "Couldn't load" panel; a redirect or a bug keeps propagating.
    if (!(e instanceof FetchAllRowsError)) throw e
    console.error('[employees] no-login list read error', { code: e.code })
    return null
  })

  const query = new URLSearchParams()
  for (const key of NO_LOGIN_FILTER_KEYS) if (filters[key]) query.set(key, filters[key])
  const back = (
    <Button asChild variant="ghost" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href={`${BASE}/list`}>← Employees list</Link>
    </Button>
  )
  const heading = (
    <PageHeading
      title="Employees with no login"
      caption="Current employees with no app account. Not everyone here needs one."
      secondary={data ? (
        <>
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
            <a href={`${BASE}/no-login/export?${query.toString()}`} download><Download aria-hidden="true" />Download CSV</a>
          </Button>
          {back}
        </>
      ) : back}
    />
  )
  if (!data) {
    return (
      <div className={cn(WIDE_PAGE, 'space-y-4 py-4 sm:py-6')}>
        {heading}
        <LoadFailedAlert what="the employees with no login" />
      </div>
    )
  }

  // The bulk send's own gate (sendBulkTrainingInvites): anyone else gets the list and the export, no dead button.
  const training = await requireSectionEdit('training')
  const canInvite = training.ok && training.access.isAdmin

  const matching = filterNoLoginRows(data.rows, filters)
  const pages = Math.max(1, Math.ceil(matching.length / PER_PAGE))
  const page = Math.min(Math.max(1, Math.trunc(Number(params.page)) || 1), pages)

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-4 sm:py-6')}>
      {heading}
      <NoLoginList
        summary={data.summary}
        currentTotal={data.currentTotal}
        total={data.rows.length}
        rows={matching.slice((page - 1) * PER_PAGE, page * PER_PAGE)}
        matchingCount={matching.length}
        // Every matching person, for "select all matching": only for someone who may send.
        inviteRows={canInvite ? matching : null}
        statuses={[...new Set(data.rows.map((r) => r.status))].sort()}
        types={[...new Set(data.rows.map((r) => r.type))].sort()}
        filters={filters}
        page={page}
        pages={pages}
      />
    </div>
  )
}
