import Link from 'next/link'
import { redirect } from 'next/navigation'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import TimesheetPage, { type TimesheetPageProps } from '@/components/reports/timesheet/TimesheetPage'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { parseFilters } from '@/lib/timesheet/filters'
import { halfEndOf, halfOf, prevHalf } from '@/lib/timesheet/half-month'
import { buildList, defaultHalf, listedStores, saOptions, toSummary, uncheckedCount, waitingItems } from '@/lib/timesheet/list'
import { loadTimesheetReads, loadTimesheetStores } from '@/lib/timesheet/load'
import { printOf, storeState } from '@/lib/timesheet/store-state'

export const metadata = { title: "McDonald's DTR" }

const DMC_HREF = '/dashboard/reports/securityassistant/mcdonalds/dtr'

/** The server pass: every listed store is read and worked out here, and only summaries are sent on. */
async function loadList(actor: string, params: Record<string, string | undefined>): Promise<TimesheetPageProps> {
  const today = getRequestTodayPHT()
  const now = new Date(getRequestNow()).toISOString()
  const currentHalf = halfOf(today)

  let half = parseFilters(params, { seesAll: false }).half
  let openedUnchecked: number | null = null
  let rows
  if (half) {
    rows = await loadTimesheetStores(actor, half)
  } else {
    const ended = prevHalf(currentHalf)
    const endedRows = await loadTimesheetStores(actor, ended)
    const unchecked = uncheckedCount(endedRows)
    half = defaultHalf(today, unchecked)
    if (half === ended) openedUnchecked = unchecked
    rows = half === ended ? endedRows : await loadTimesheetStores(actor, half)
  }

  const seesAll = rows.some((r) => r.level === 'office' || r.level === 'head_sa')
  const { sa } = parseFilters(params, { seesAll })
  const listed = listedStores(rows, sa)

  // A covered store shows its name and dates in the list, so it is not read here.
  const ids = listed.rows.filter((r) => r.level !== 'cover').map((r) => r.id)
  const reads = await loadTimesheetReads(actor, ids, half)
  if (reads.length !== ids.length) throw new Error('timesheet reads did not load for every listed store')
  const states = new Map(reads.map((read) => [read.detachment_id, storeState(read, now)]))
  const summaries = new Map(
    reads.map((read) => {
      const state = states.get(read.detachment_id)!
      return [read.detachment_id, toSummary(read, state, printOf(state))]
    }),
  )

  const yesterday = addDaysPHT(today, -1)
  const end = halfEndOf(half)

  return {
    half,
    currentHalf,
    openedUnchecked,
    defaultDay: yesterday < half ? half : yesterday > end ? end : yesterday,
    seesAll,
    unknownSa: listed.unknownSa,
    groups: buildList(listed.rows, summaries, { seesAll }),
    saOptions: seesAll ? saOptions(rows) : [],
    waiting: waitingItems(reads, states, { seesAll, rows: listed.rows }),
  }
}

export default async function DailyTimeRecordPage({
  searchParams,
}: {
  searchParams: Promise<{ half?: string; sa?: string }>
}) {
  const access = await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const isSa = access.roles.includes('sa')

  if (!isSa && !access.isAdmin) {
    if (!access.roles.includes('supervisor')) redirect('/dashboard')
    return (
      <div>
        <McDonaldsTabBar />
        <div className="space-y-4 px-4 py-4 md:px-6">
          <PageHeading title="McDonald's DTR" />
          <p className="text-sm">
            This page is for Security Assistants. Your DTR work is on the{' '}
            <Link href={DMC_HREF} className="inline-flex min-h-[44px] items-center text-link underline md:min-h-0">DMC tab</Link>.
          </p>
        </div>
      </div>
    )
  }

  let data: TimesheetPageProps | null = null
  try {
    data = await loadList(access.userId, params)
  } catch (error) {
    console.error('[timesheet] list did not load', { error })
  }

  return (
    <div>
      <McDonaldsTabBar />
      {data ? (
        <TimesheetPage {...data} />
      ) : (
        <div className="space-y-4 px-4 py-4 md:px-6">
          <PageHeading title="McDonald's DTR" />
          <LoadFailedAlert what="the stores" />
        </div>
      )}
    </div>
  )
}
