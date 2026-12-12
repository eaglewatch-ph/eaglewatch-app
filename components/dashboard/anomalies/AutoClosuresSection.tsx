// components/dashboard/anomalies/AutoClosuresSection.tsx
// "Closed automatically in the last 30 days": the drill page's second section, so a wrong close is easy to find and
// reopen (the store link opens the profile, where the status can be changed back). Server component: PhtDate /
// PhtDateTime render without a clock read.

import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { RecentAutoClosures } from '@/lib/detachments/auto-close-closures'

export const AUTO_CLOSURES_ERROR_TEXT =
  "Couldn't load the stores closed automatically right now. Try again in a moment."

export function AutoClosuresSection({ closures }: { closures: RecentAutoClosures }) {
  return (
    <section className={cn(WIDE_PAGE, 'pb-6 space-y-3')} aria-labelledby="auto-closures-heading">
      <h2 id="auto-closures-heading" className="text-lg font-semibold text-gray-900">
        Closed automatically in the last 30 days
      </h2>
      {closures.state === 'not_installed' ? (
        <p className="text-sm text-gray-500">Not available yet</p>
      ) : closures.state === 'error' ? (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {AUTO_CLOSURES_ERROR_TEXT}
        </p>
      ) : closures.rows.length === 0 ? (
        <p className="text-sm text-gray-500">No stores were closed automatically in the last 30 days.</p>
      ) : (
        <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50">
                {['Store', 'Last day of manhours', 'Closed on'].map((h) => (
                  <th key={h} className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-gray-500">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {closures.rows.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50 transition-colors">
                  <td className="px-4 py-3 font-medium text-gray-900">
                    <Link
                      href={`/dashboard/admin/clients/detachments/${r.detachmentId}`}
                      className={cn('inline-flex items-center md:inline hover:underline text-blue-700', TAP_MD)}
                    >
                      {r.name || '(unnamed store)'}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-gray-500"><PhtDate ymd={r.lastEnd} /></td>
                  <td className="px-4 py-3 text-gray-500"><PhtDateTime value={r.closedAt} preset="medium" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
