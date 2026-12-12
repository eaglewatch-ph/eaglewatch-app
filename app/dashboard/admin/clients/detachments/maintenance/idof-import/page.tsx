import { requireAdmin } from '@/lib/auth'
import { loadIdofImportRuns } from '@/lib/idof-import/runs-history'
import { loadOptionListOrEmpty } from '@/lib/option-lists/load'
import IdofImportClient from './IdofImportClient'
import RunsPanel from './RunsPanel'

export const metadata = { title: 'IDOF Import' }


export const dynamic = 'force-dynamic'

export default async function IdofImportPage() {
  await requireAdmin()
  const [runs, cityList] = await Promise.all([loadIdofImportRuns(), loadOptionListOrEmpty('city')])
  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      <div>
        <h1 className="text-xl font-semibold">IDOF sheet import</h1>
        <p className="mt-1 text-sm text-gray-500">
          Backfills the &ldquo;IDOF MONITORING&rdquo; sheet&rsquo;s pre-2024 history into the app ledger and
          copies its paper trail onto matching 2024+ entries. Preview is read-only; nothing is written
          until you confirm. Backfilled entries are end-capped at 2023-12-31 so current authorized-headcount
          math is untouched.
        </p>
      </div>
      <IdofImportClient cityOptions={cityList.options} cityPerms={cityList.perms} cityDegraded={cityList.degraded} />
      <RunsPanel runs={runs} />
    </div>
  )
}
