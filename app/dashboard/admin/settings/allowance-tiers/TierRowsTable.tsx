// app/dashboard/admin/settings/allowance-tiers/TierRowsTable.tsx
import { tierPeso } from '@/lib/allowance/tier-draft'
import type { TierRow } from '@/lib/allowance/types'

/** One version's tiers, read only. */
export default function TierRowsTable({ rows }: { rows: TierRow[] }) {
  return (
    <table className="w-full max-w-2xl table-fixed text-sm tabular-nums">
      <thead className="text-xs text-muted-foreground">
        <tr className="border-b">
          <th scope="col" className="px-2 py-1 text-right align-bottom font-medium">Guards (at least)</th>
          <th scope="col" className="px-2 py-1 text-right align-bottom font-medium">Amount</th>
          <th scope="col" className="px-2 py-1 text-right align-bottom font-medium">Extra per guard</th>
        </tr>
      </thead>
      <tbody className="divide-y">
        {rows.map((r) => (
          <tr key={r.threshold}>
            <td className="px-2 py-1.5 text-right">{r.threshold}</td>
            <td className="break-words px-2 py-1.5 text-right">{tierPeso(r.amount)}</td>
            <td className="break-words px-2 py-1.5 text-right">{tierPeso(r.per_guard_addl)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
