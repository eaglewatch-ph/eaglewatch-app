import Link from 'next/link'
import { loadReclassificationHistory } from '@/lib/employees/reclassification-history'
import { reclassifyDirectionShortLabel, type ReclassifyDirectionFilter } from '@/lib/employees/reclassify-pure'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import PromotionsFilterBar from './PromotionsFilterBar'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

/** Build a query string that preserves from/to/q while varying the dir param. */
function dirHref(direction: string | undefined, from: string | undefined, to: string | undefined, q: string | undefined): string {
  const p = new URLSearchParams()
  p.set('view', 'promotions')
  if (direction) p.set('dir', direction)
  if (from) p.set('from', from)
  if (to) p.set('to', to)
  if (q) p.set('q', q)
  return `?${p.toString()}`
}

export default async function PromotionsTab({
  page,
  direction,
  from,
  to,
  q,
}: {
  page: number
  direction?: ReclassifyDirectionFilter
  from?: string
  to?: string
  q?: string
}) {
  const { rows, total, pageSize } = await loadReclassificationHistory({ page, direction, from, to, q })
  const pages = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div className="space-y-3">
      <PromotionsFilterBar />
      <div className="flex items-center justify-between gap-2">
        <div className="flex gap-2 text-sm">
          <Link href={dirHref(undefined, from, to, q)} className={cn(TAP_MD, 'inline-flex items-center', !direction ? 'font-semibold text-blue-700' : 'text-gray-500')}>All</Link>
          <Link href={dirHref('promote', from, to, q)} className={cn(TAP_MD, 'inline-flex items-center', direction === 'promote' ? 'font-semibold text-blue-700' : 'text-gray-500')}>Promotions</Link>
          <Link href={dirHref('demote', from, to, q)} className={cn(TAP_MD, 'inline-flex items-center', direction === 'demote' ? 'font-semibold text-blue-700' : 'text-gray-500')}>Demotions</Link>
          <Link href={dirHref('lateral', from, to, q)} className={cn(TAP_MD, 'inline-flex items-center', direction === 'lateral' ? 'font-semibold text-blue-700' : 'text-gray-500')}>Role changes</Link>
        </div>
        <ExportCsvButton
          exportPath="/dashboard/admin/human-resources/supervisors/export-promotions"
          label="Export CSV"
        />
      </div>
      <div className="overflow-x-auto border border-gray-200 rounded-lg">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              <th className="text-left px-3 py-2">Date</th>
              <th className="text-left px-3 py-2">Person</th>
              <th className="text-left px-3 py-2">Change</th>
              <th className="text-left px-3 py-2">Detachment</th>
              <th className="text-left px-3 py-2">Reason</th>
              <th className="text-left px-3 py-2">Changed by</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 && (
              <tr><td colSpan={6} className="px-3 py-6 text-center text-gray-400">No reclassifications yet.</td></tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="px-3 py-2 whitespace-nowrap"><PhtDateTime value={r.changed_at} preset="medium" /></td>
                <td className="px-3 py-2">
                  <Link href={`/dashboard/admin/human-resources/employees/${r.employee_id}`} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>
                    {r.full_name ?? '—'}{r.guard_code ? ` · #${r.guard_code}` : ''}
                  </Link>
                </td>
                <td className="px-3 py-2">
                  <span className={`text-xs font-semibold px-2 py-0.5 rounded ${r.direction === 'promote' ? 'bg-emerald-100 text-emerald-800' : r.direction === 'lateral' ? 'bg-sky-100 text-sky-800' : 'bg-amber-100 text-amber-800'}`}>
                    {reclassifyDirectionShortLabel(r.direction)}
                  </span>
                  <span className="ml-2 text-gray-600">{r.from_type} → {r.to_type}</span>
                </td>
                <td className="px-3 py-2">{r.detachment_name ?? '—'}</td>
                <td className="px-3 py-2 text-gray-600">{r.reason ?? '—'}</td>
                <td className="px-3 py-2 text-gray-500 text-xs">{r.changed_by_email ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="flex justify-center gap-2 text-sm">
          {Array.from({ length: pages }, (_, i) => i + 1).map((p) => {
            const pp = new URLSearchParams()
            pp.set('view', 'promotions')
            if (direction) pp.set('dir', direction)
            if (from) pp.set('from', from)
            if (to) pp.set('to', to)
            if (q) pp.set('q', q)
            pp.set('page', String(p))
            return (
              <Link key={p} href={`?${pp.toString()}`}
                className={cn(TAP_MD, 'inline-flex items-center', p === page ? 'font-semibold text-blue-700' : 'text-gray-500')}>{p}</Link>
            )
          })}
        </div>
      )}
    </div>
  )
}
