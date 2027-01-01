// The printable face of the McDonald's DTR page with the page's filters: one table per store. SAs and the admin tier with the section only,
// read as the signed-in user (see ../report.ts for what it holds).
import { redirect } from 'next/navigation'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { halfLabel } from '@/lib/timesheet/half-month'
import { loadReport, type Report, type ReportStore } from '../report'
import PrintButton from './PrintButton'

export const metadata = { title: "McDonald's DTR print" }

function StoreTable({ store }: { store: ReportStore }) {
  return (
    // On paper a store stays on one page: a row that runs over to the next one would not say whose store it is.
    <section className="break-inside-avoid space-y-1">
      <h3 className="break-after-avoid break-words text-sm font-semibold">
        {store.name} <span className="font-normal text-muted-foreground">({store.status})</span>
      </h3>
      {store.lines.length ? (
        <div className="overflow-x-auto print:overflow-visible">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr>
                <th scope="col" className="border p-1 text-left">Guard</th>
                {store.dates.map((date) => <th key={date} scope="col" className="border p-1">{formatShortDatePHT(date)}</th>)}
                <th scope="col" className="border p-1">Hours counted</th>
              </tr>
            </thead>
            <tbody>
              {store.lines.map((line) => (
                <tr key={line.guardId} className="break-inside-avoid">
                  <th scope="row" className="min-w-32 break-words border p-1 text-left font-medium">{line.guard}</th>
                  {line.cells.map((cell, i) => <td key={store.dates[i]} className="border p-1 text-center">{cell}</td>)}
                  <td className="border p-1 text-center font-semibold">{line.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">No guard on this store in this half month.</p>
      )}
    </section>
  )
}

export default async function DailyTimeRecordPrintPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const access = await requireSectionViewPage('reports-sa')
  if (!access.isAdmin && !access.roles.includes('sa')) redirect('/dashboard')
  const params = await searchParams

  let report: Report | null = null
  try {
    report = await loadReport(access.userId, params)
  } catch (error) {
    console.error('[timesheet] print did not load', { error })
  }
  if (!report) {
    return (
      <div className="px-4 py-4 md:px-6">
        <LoadFailedAlert what="the stores" />
      </div>
    )
  }

  return (
    <div className="print-root space-y-6 bg-card px-4 py-4 md:px-6">
      <style>{'@page { size: landscape; margin: 8mm }'}</style>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="break-words text-xl font-semibold">McDonald&apos;s DTR, {halfLabel(report.half)}, {report.half.slice(0, 4)}</h1>
        <PrintButton />
      </div>
      {!report.groups.length && <p className="text-sm">No store matches these filters.</p>}
      {report.groups.map((group) => (
        <div key={group.key} className="space-y-3">
          <h2 className="break-after-avoid break-words text-base font-semibold">{group.name}</h2>
          {group.stores.map((store) => <StoreTable key={store.id} store={store} />)}
        </div>
      ))}
    </div>
  )
}
