// components/dashboard/cards/PayrollBatchesAtCutoffCard.tsx
import { CardShell } from '../CardShell'
import { CardExportMenu } from '../CardExportMenu'
import { getPayrollBatchesAtCutoffData, type PayrollBatchAtCutoff } from '@/lib/dashboard/actions/payroll-batches-at-cutoff'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { ColumnDef } from '@/lib/dashboard/csv-export'

// Wide card (spanCols={2}) with custom render — each batch has its own
// progress bar showing DTR confirmation rate, so the standard
// CardItemList doesn't fit. Inline render is intentional per plan §H12.

// CSV columns use only string keys — function-typed `field` accessors can't
// cross the Server→Client boundary into <CardExportMenu>. Derived values
// (confirmPctRounded) are computed below into a fresh exportRows shape.
type ExportRow = Pick<PayrollBatchAtCutoff, 'periodLabel' | 'label' | 'cutoffLabel' | 'daysToCutoff'> & {
  confirmPctRounded: number
}
const csvColumns: ColumnDef<ExportRow>[] = [
  { label: 'Period', field: 'periodLabel' },
  { label: 'Batch', field: 'label' },
  { label: 'Cutoff', field: 'cutoffLabel' },
  { label: 'Days to Cutoff', field: 'daysToCutoff' },
  { label: 'Confirm %', field: 'confirmPctRounded' },
]

export async function PayrollBatchesAtCutoffCard() {
  const data = await getPayrollBatchesAtCutoffData()
  const exportRows: ExportRow[] = data.batches.map((b) => ({
    periodLabel: b.periodLabel,
    label: b.label,
    cutoffLabel: b.cutoffLabel,
    daysToCutoff: b.daysToCutoff,
    confirmPctRounded: Math.round(b.confirmPct),
  }))

  return (
    <CardShell
      cardKey="payroll-batches-at-cutoff"
      title="Payroll batches at cutoff"
      subtitle="Next 7 days · each batch has its own period · ≥1 critical = red"
      heroNum={data.heroNum}
      severity={data.severity}
      spanCols={2}
      viewAllHref={data.viewAllHref}
      viewAllLabel="Open payroll batches →"
      asOfMs={data.asOfMs}
      menuSlot={
        <CardExportMenu
          label="Payroll batches at cutoff"
          filename={`payroll-batches-at-cutoff-${getRequestTodayPHT()}.csv`}
          rows={exportRows}
          columns={csvColumns}
        />
      }
    >
      {data.batches.length === 0 ? (
        <p className="text-sm text-gray-400 py-2">No batches at cutoff in the next 7 days.</p>
      ) : (
        <div className="space-y-2.5">
          {data.batches.map((b) => (
            <div key={b.id} className="border-b border-gray-100 last:border-0 pb-2 last:pb-0">
              <div className="flex items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900 truncate">{b.label}</p>
                  <p className="text-[10px] text-gray-500">{b.periodLabel} · cutoff {b.cutoffLabel}</p>
                </div>
                <span
                  className={`text-xs font-semibold ${
                    b.daysToCutoff <= 1
                      ? 'text-red-600'
                      : b.daysToCutoff <= 3
                        ? 'text-amber-600'
                        : 'text-gray-600'
                  }`}
                >
                  {b.daysToCutoff}d
                </span>
              </div>
              <div className="mt-1.5 flex items-center gap-2">
                <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                  <div
                    className={`h-full ${
                      b.confirmPct >= 80
                        ? 'bg-green-500'
                        : b.confirmPct >= 50
                          ? 'bg-amber-500'
                          : 'bg-red-500'
                    }`}
                    style={{ width: `${Math.min(100, b.confirmPct)}%` }}
                    aria-hidden="true"
                  />
                </div>
                <span className="text-[10px] text-gray-500 tabular-nums w-9 text-right">
                  {Math.round(b.confirmPct)}%
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </CardShell>
  )
}
