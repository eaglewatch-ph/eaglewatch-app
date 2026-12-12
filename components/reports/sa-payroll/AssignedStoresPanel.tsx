import { PhtTime } from '@/components/datetime/PhtTime'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { AssignedStoresResult } from '@/lib/sa-payroll/assigned-stores'
import { CURRENT_ASSIGNMENT_NOTE as CURRENT_NOTE } from '@/lib/sa-payroll/assigned-stores-note'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { plannedVsActual, type PeriodStores } from '@/lib/sa-payroll/planned-vs-actual'

/** Day page: each assigned store visited / not visited, plus visits outside the assignment. Never an empty comparison on a failed read. */
export function AssignedStoresPanel({ stores, visits }: { stores: AssignedStoresResult; visits: DayVisit[] | null }) {
  return (
    <section aria-labelledby="assigned-stores-h" className="space-y-2">
      <h2 id="assigned-stores-h" className="text-base font-semibold text-gray-900">Assigned stores</h2>
      <p className="text-xs text-gray-600">{CURRENT_NOTE}</p>
      <Body stores={stores} visits={visits} />
    </section>
  )
}

function Body({ stores, visits }: { stores: AssignedStoresResult; visits: DayVisit[] | null }) {
  if (!stores.ok) return <p role="status" className="text-sm text-gray-600">Couldn&apos;t load the assigned stores — reload to try again.</p>
  if (visits === null) return <p role="status" className="text-sm text-gray-600">Couldn&apos;t load this day&apos;s visits, so they can&apos;t be compared with the assigned stores.</p>
  if (stores.stores.length === 0 && visits.length === 0) return <p className="text-sm text-gray-600">No stores are currently assigned to this SA.</p>
  const { planned, outside } = plannedVsActual(stores.stores, visits)
  return (
    <>
      {planned.length === 0 && <p className="text-sm text-gray-600">No stores are currently assigned to this SA.</p>}
      <ul className="space-y-1 text-sm">
        {planned.map((p) => (
          <li key={p.detachmentId} className="flex flex-wrap items-baseline gap-x-2">
            <span aria-hidden>{p.visited ? '✓' : '–'}</span>
            <span className="font-medium">{p.name}</span>
            <span className={p.visited ? 'text-emerald-800' : 'text-gray-600'}>
              {p.visited ? (
                <>Visited{p.arrivals.length > 0 && <> · {p.arrivals.map((t, i) => <span key={`${t}-${i}`}>{i > 0 && ', '}<PhtTime value={t} /></span>)}</>}</>
              ) : 'Not visited'}
            </span>
          </li>
        ))}
      </ul>
      {outside.length > 0 && (
        <ul className="space-y-1 text-sm">
          {outside.map((v) => (
            <li key={`${v.source}:${v.id}`} className="flex flex-wrap items-baseline gap-x-2">
              <span aria-hidden>!</span>
              <span className="font-medium">{v.storeName ?? 'Unnamed store'}</span>
              <span className="text-amber-800">Visited{v.arrivedAt && <> · <PhtTime value={v.arrivedAt} /></>} · outside assignment</span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** Detail page: visits per assigned store over the half-month. */
export function PeriodStoresPanel({ stores, summary }: { stores: AssignedStoresResult; summary: PeriodStores | null }) {
  return (
    <section aria-labelledby="period-stores-h" className="space-y-2 rounded-xl border border-gray-200 bg-white p-3">
      <h2 id="period-stores-h" className="text-base font-semibold text-gray-900">Currently assigned stores: visits this period</h2>
      <p className="text-xs text-gray-600">{CURRENT_NOTE}</p>
      {!stores.ok || summary === null ? (
        <p role="status" className="text-sm text-gray-600">Couldn&apos;t load the assigned stores or this period&apos;s visits — reload to try again.</p>
      ) : summary.rows.length === 0 ? (
        <p className="text-sm text-gray-600">No stores are currently assigned to this SA.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-gray-600"><th className="py-1 pr-3">Store</th><th className="py-1 pr-3">Visits</th><th className="py-1 pr-3">Days visited</th><th className="py-1">Last visit</th></tr></thead>
            <tbody>
              {summary.rows.map((r) => (
                <tr key={r.detachmentId} className="border-t border-gray-100">
                  <td className="py-1 pr-3 font-medium">{r.name}</td>
                  <td className="py-1 pr-3">{r.visits}</td>
                  <td className="py-1 pr-3">{r.visitDays}</td>
                  <td className="py-1">{r.lastVisitDate ? formatShortDatePHT(r.lastVisitDate) : 'Never'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {stores.ok && summary !== null && summary.outsideVisits > 0 && (
        <p className="text-xs text-amber-800">{summary.outsideVisits} {summary.outsideVisits === 1 ? 'visit' : 'visits'} outside the assignment this period.</p>
      )}
    </section>
  )
}
