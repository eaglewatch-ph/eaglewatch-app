// app/dashboard/admin/manhour/dmc/unsigned/page.tsx
// "Unsigned DMC" tab of the DMC & DAR hub: stores with a payroll period (from UNSIGNED_DMC_FROM) that has no signed live payroll DMC yet.
import { redirect } from 'next/navigation'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadUnsignedDmc, type UnsignedDmcData } from '@/lib/dmc/unsigned-dmc'
import { UNSIGNED_DMC_FROM } from '@/lib/dmc/unsigned-dmc-fold'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { Button } from '@/components/ui/button'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { UnsignedDmcTable } from './UnsignedDmcTable'

export const metadata = { title: 'Unsigned DMC' }

export const dynamic = 'force-dynamic'

export default async function UnsignedDmcPage({ searchParams }: { searchParams: Promise<{ client?: string }> }) {
  const access = await getAdminAccess()
  // Same gate as the DMC tab: the manhour layout already admitted this viewer; one who lacks only manhour-dmc is sent to DAR.
  if (access && !canViewSection(access, 'manhour-dmc') && canViewSection(access, 'manhour')) redirect('/dashboard/admin/manhour/dar')
  if (!access || !canViewSection(access, 'manhour-dmc')) redirect('/dashboard')

  const sp = await searchParams
  const today = getRequestTodayPHT()
  let data: UnsignedDmcData | null = null
  try {
    data = await loadUnsignedDmc(await createClient(), today)
  } catch (e) {
    console.error('[unsigned-dmc] load failed', e)
  }

  return (
    <main className={cn(WIDE_PAGE, 'space-y-6 py-6')}>
      <PageHeading
        title="Unsigned DMC"
        caption={`Stores whose payroll DMC has no signed copy yet, for periods from ${formatShortDatePHT(UNSIGNED_DMC_FROM, { year: true })}.`}
      />
      {!data ? <LoadFailedAlert what="the unsigned DMC list" /> : <Body data={data} client={sp.client} />}
    </main>
  )
}

function Body({ data, client }: { data: UnsignedDmcData; client: string | undefined }) {
  const clientId = data.clients.some((c) => c.id === client) ? client : undefined
  const rows = clientId ? data.rows.filter((r) => r.clientId === clientId) : data.rows
  const overdue = rows.filter((r) => r.overdue).length
  return (
    <>
      <p className="text-sm" aria-live="polite">
        <span className="text-2xl font-semibold">{rows.length}</span> unsigned{overdue > 0 ? <>, <span className="font-semibold text-danger-fg">{overdue} overdue</span></> : null}
      </p>
      <form method="get" className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm">
          Client
          <select
            name="client"
            defaultValue={clientId ?? ''}
            className={cn('rounded-md border border-input bg-background px-3 text-base md:text-sm', TAP_SELECT_MD)}
          >
            <option value="">All clients</option>
            {data.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <Button type="submit" variant="outline" className={TAP_MD}>Apply</Button>
      </form>
      <Panel>
        {rows.length === 0
          ? <EmptyState kind="nothing-yet" message={`Every store has a signed payroll DMC for periods from ${formatShortDatePHT(UNSIGNED_DMC_FROM, { year: true })}.`} />
          : <UnsignedDmcTable rows={rows} />}
      </Panel>
    </>
  )
}
