import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type HeadcountGroup = {
  sheetRowId: string
  name: string
  cells: { field: string; sheetValue: string | null; appValue: string | null }[]
  sites: { id: string; name: string; excluded: boolean; /** Counted with its main (no sheet row of its own): not one of the row's links. */ pooledSub?: boolean }[]
  /** The sheet row's current links differ from the sites the check compared: the action links would point at the wrong sites. */
  sitesChanged: boolean
}
export type ArithmeticItem = { id: string; name: string; field: string; detail: string }

export function SheetVsIdofTable({ groups, arithmetic, hasCheck, failed, lastOkAt }: {
  groups: HeadcountGroup[]
  arithmetic: ArithmeticItem[]
  hasCheck: boolean
  failed: { error: string | null; kind: string | null } | null
  lastOkAt: string | null
}) {
  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-600">
        The master sheet&apos;s weekly headcount against the app for the next 7 days (a combined sheet row is compared with the total of its sites).
        {lastOkAt ? <> Last check: <PhtDate instant={lastOkAt} />.</> : null}
      </p>
      {!hasCheck && !failed && <p className="text-sm text-gray-700">No check has run yet — press Check now on the Master sheet check page.</p>}
      {failed && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">
          The last check failed{failed.error ? `: ${failed.error}` : ''}{failed.kind ? ` (reason: ${failed.kind})` : ''}.{hasCheck ? ' Showing the last successful check.' : ''}
        </p>
      )}
      {hasCheck && groups.length === 0 && <p className="text-sm text-gray-700">No headcount differences: every paired sheet row matches the app.</p>}
      {groups.map((g) => (
        <section key={g.sheetRowId} className="rounded-xl border border-gray-200 bg-white p-4 space-y-2">
          <h2 className="font-medium text-gray-900">{g.name}</h2>
          <ul className="text-sm text-gray-800 space-y-1">
            {g.cells.map((c) => (
              <li key={c.field}><span className="font-medium">{c.field}</span>: sheet {c.sheetValue ?? '—'} · app {c.appValue ?? '—'}</li>
            ))}
          </ul>
          {g.sitesChanged ? (
            <p className="text-sm text-amber-800">Sites changed since the last check — press Check now.</p>
          ) : (
            <p className="text-sm text-gray-700">
              {g.sites.map((s) => (
                s.excluded ? (
                  <span key={s.id} className="mr-3 text-gray-500">{s.name} (terminated, not counted)</span>
                ) : (
                  <Link key={s.id} href={`/dashboard/admin/clients/detachments/${s.id}/idofs/new`} className={cn(TAP_MD, 'mr-3 inline-flex items-center underline')}>Add IDOF entry for {s.name}</Link>
                )
              ))}
            </p>
          )}
        </section>
      ))}
      {arithmetic.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-medium text-gray-900">Sheet doesn&apos;t add up</h2>
          <p className="text-sm text-gray-600">The sheet&apos;s own reduction arithmetic: the base count minus the reduction is not what the weekly grid shows. Only the sheet&apos;s owner can fix these.</p>
          <ul className="text-sm text-gray-800 space-y-1">
            {arithmetic.map((a) => <li key={a.id}><span className="font-medium">{a.name}</span> · {a.field}: {a.detail}</li>)}
          </ul>
        </section>
      )}
    </div>
  )
}
