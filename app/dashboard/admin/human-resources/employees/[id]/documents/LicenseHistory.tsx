'use client'

import { useState } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { LICENSE_HISTORY_EMPTY, licenseChange, licenseHistoryTitle, licenseWriterLabel } from '@/lib/doc201/license-history'
import type { LicenseHistory as LicenseHistoryData, LicenseHistoryRow } from './queries'

function ChangeText({ row }: { row: LicenseHistoryRow }) {
  const c = licenseChange(row.oldExpiry, row.newExpiry)
  switch (c.kind) {
    case 'changed':
      return <><PhtDate ymd={c.from} className="text-gray-500" /> → <PhtDate ymd={c.to} className="font-medium text-gray-900" /></>
    case 'set':
      return <>set to <PhtDate ymd={c.to} className="font-medium text-gray-900" /></>
    case 'cleared':
      return <>cleared</>
    default:
      return <>—</>
  }
}

/**
 * The licence's own change log (doc201_license_changes) for one employee: every set, change and clearing with the path that made it.
 * Independent of a Security License record. Plain-data props only; a failed read says so with the loader's fixed text.
 */
export default function LicenseHistory({ history }: { history: LicenseHistoryData }) {
  const [open, setOpen] = useState(false)

  if (!history.ok) {
    return (
      <section aria-label="Licence history" className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <h2 className="px-4 py-3 text-sm font-semibold text-gray-800">Licence history</h2>
        <p role="status" className="px-4 pb-3 text-xs text-amber-800">{history.error}</p>
      </section>
    )
  }

  return (
    <section aria-label="Licence history" className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((s) => !s)}
        className={cn(TAP_MD, 'w-full px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between text-left')}
        aria-expanded={open}
      >
        <h2 className="text-sm font-semibold text-gray-800">{licenseHistoryTitle(history.rows.length)}</h2>
        <span className="text-xs text-gray-500">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div data-testid="license-history-body">
          {history.rows.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-gray-400">{LICENSE_HISTORY_EMPTY}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
                  <tr>
                    <th scope="col" className="px-4 py-2 text-left font-medium">When</th>
                    <th scope="col" className="px-4 py-2 text-left font-medium">Change</th>
                    <th scope="col" className="px-4 py-2 text-left font-medium">How</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {history.rows.map((r) => (
                    <tr key={r.id}>
                      <td className="px-4 py-2 whitespace-nowrap text-gray-700"><PhtDateTime value={r.changedAt} preset="medium" /></td>
                      <td className="px-4 py-2 whitespace-nowrap tabular-nums text-gray-700"><ChangeText row={r} /></td>
                      <td className="px-4 py-2 text-gray-700">
                        {licenseWriterLabel(r.writer)}
                        {r.ledgerConflicted && (
                          <span className="ml-2 inline-block rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                            Conflicting record
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {history.since && (
            <p className="border-t border-gray-100 px-4 py-2 text-xs text-gray-500" data-testid="license-history-since">
              History since <PhtDate instant={history.since} />
            </p>
          )}
        </div>
      )}
    </section>
  )
}
