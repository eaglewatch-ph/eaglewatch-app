// components/dashboard/cards/SalaryReleaseTodayCard.tsx
import { CardShell } from '../CardShell'
import { CardExportMenu } from '../CardExportMenu'
import { getSalaryReleaseTodayData, type SalaryReleaseBatch } from '@/lib/dashboard/actions/salary-release-today'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Wide card (spanCols={2}) with custom render — each releasing batch
// shows its period range, hero guard count, and top-3 detachments by
// guard count. No ₱ amount column exists in the schema today (see the
// SIMPLIFICATION note in the server action); the card renders "—" in
// the amount slot and the subtitle calls this out.

// CSV columns use only string keys — function-typed `field` accessors can't
// cross the Server→Client boundary into <CardExportMenu>. The Amount field
// is preformatted into a string per-row.
type ExportRow = Pick<SalaryReleaseBatch, 'label' | 'periodLabel' | 'guardCount' | 'dtrGuardCount'> & {
  amountFormatted: string
}
const csvColumns: ColumnDef<ExportRow>[] = [
  { label: 'Batch', field: 'label' },
  { label: 'Period', field: 'periodLabel' },
  { label: 'On Duty', field: 'guardCount' },
  { label: 'With DTR', field: 'dtrGuardCount' },
  { label: 'Amount', field: 'amountFormatted' },
]

export async function SalaryReleaseTodayCard() {
  const data = await getSalaryReleaseTodayData()
  const exportRows: ExportRow[] = data.batches.map((b) => ({
    label: b.label,
    periodLabel: b.periodLabel,
    guardCount: b.guardCount,
    dtrGuardCount: b.dtrGuardCount,
    amountFormatted: b.amountPhp != null ? String(b.amountPhp) : '—',
  }))

  return (
    <CardShell
      cardKey="salary-release-today"
      title="Salary release today"
      subtitle="Today · batches releasing · on-duty headcount + DTR-records subset (₱ not in schema)"
      heroNum={data.heroNum}
      severity={data.severity}
      spanCols={2}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open payroll periods →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Salary release today"
          filename={`salary-release-today-${getRequestTodayPHT()}.csv`}
          rows={exportRows}
          columns={csvColumns}
        />
      }
    >
      {data.batches.length === 0 ? (
        <p className="text-sm text-gray-400 py-2">No payroll releases today.</p>
      ) : (
        <div className="space-y-2.5">
          {data.batches.map((b) => {
            const topThree = b.detachments.slice(0, 3)
            const rest = b.detachments.slice(3)
            return (
              <div key={b.id} className="border-b border-gray-100 last:border-0 pb-2 last:pb-0">
                <div className="flex items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900 truncate">{b.label}</p>
                    <p className="text-[10px] text-gray-500">{b.periodLabel}</p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-xs font-semibold text-gray-900 tabular-nums">
                      {b.guardCount} on duty
                      <span className="text-gray-400 font-normal">
                        {' '}({b.dtrGuardCount} with DTR)
                      </span>
                    </p>
                    <p className="text-[10px] text-gray-400">₱ —</p>
                  </div>
                </div>
                {topThree.length > 0 && (
                  <ul className="mt-1 space-y-0.5">
                    {topThree.map((d) => (
                      <li key={d.id} className="flex items-center justify-between gap-2 text-[10px] text-gray-600">
                        <span className="truncate">{d.name}</span>
                        <span className="tabular-nums text-gray-500 shrink-0">
                          {d.guardCount}
                          <span className="text-gray-400"> ({d.dtrGuardCount})</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {rest.length > 0 && (
                  <details className="mt-1">
                    <summary className="text-[10px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer list-none">
                      View all {b.detachments.length} detachments →
                    </summary>
                    <ul className="mt-1 space-y-0.5">
                      {rest.map((d) => (
                        <li key={d.id} className="flex items-center justify-between gap-2 text-[10px] text-gray-600">
                          <span className="truncate">{d.name}</span>
                          <span className="tabular-nums text-gray-500 shrink-0">
                            {d.guardCount}
                            <span className="text-gray-400"> ({d.dtrGuardCount})</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            )
          })}
        </div>
      )}

      {data.nextRelease && (
        <div className="mt-3 pt-3 border-t border-gray-200">
          <div className="flex items-baseline justify-between gap-2 mb-1.5">
            <p className="text-xs font-semibold text-gray-700">Next salary release</p>
            <p className="text-[10px] text-gray-500 tabular-nums flex items-center gap-2">
              <span>
                {data.nextRelease.dateLabel}
                {data.nextRelease.daysAway > 0 && (
                  <span className="text-gray-400"> · in {data.nextRelease.daysAway} day{data.nextRelease.daysAway === 1 ? '' : 's'}</span>
                )}
              </span>
              <a
                href={`${data.viewAllHref}?release=${data.nextRelease.date}`}
                className={cn('inline-flex items-center md:inline text-blue-600 hover:text-blue-700 font-medium', TAP_MD)}
              >
                View all →
              </a>
            </p>
          </div>
          {data.nextRelease.batches.length === 0 ? (
            <p className="text-[11px] text-gray-400">No batches scheduled.</p>
          ) : (
            <div className="space-y-2">
              {data.nextRelease.batches.map((b) => {
                const topThree = b.detachments.slice(0, 3)
                const rest = b.detachments.slice(3)
                return (
                  <div key={b.id} className="border-b border-gray-100 last:border-0 pb-1.5 last:pb-0">
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-gray-800 truncate">{b.label}</p>
                        <p className="text-[10px] text-gray-500">{b.periodLabel}</p>
                      </div>
                      <p className="text-[11px] font-semibold text-gray-700 tabular-nums shrink-0">
                        {b.guardCount} on duty
                        <span className="text-gray-400 font-normal">
                          {' '}({b.dtrGuardCount} with DTR)
                        </span>
                      </p>
                    </div>
                    {topThree.length > 0 && (
                      <ul className="mt-0.5 space-y-0.5">
                        {topThree.map((d) => (
                          <li key={d.id} className="flex items-center justify-between gap-2 text-[10px] text-gray-600">
                            <span className="truncate">{d.name}</span>
                            <span className="tabular-nums text-gray-500 shrink-0">
                              {d.guardCount}
                              <span className="text-gray-400"> ({d.dtrGuardCount})</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                    {rest.length > 0 && (
                      <details className="mt-1">
                        <summary className="text-[10px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer list-none">
                          View all {b.detachments.length} detachments →
                        </summary>
                        <ul className="mt-1 space-y-0.5">
                          {rest.map((d) => (
                            <li key={d.id} className="flex items-center justify-between gap-2 text-[10px] text-gray-600">
                              <span className="truncate">{d.name}</span>
                              <span className="tabular-nums text-gray-500 shrink-0">
                                {d.guardCount}
                                <span className="text-gray-400"> ({d.dtrGuardCount})</span>
                              </span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </CardShell>
  )
}
