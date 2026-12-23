'use client'

// Export-to-CSV button for the admin queue pages. Links to a sibling
// `export` route handler that re-runs the page's filters server-side and
// streams a CSV download (Content-Disposition: attachment). The button
// forwards the CURRENT URL search params so the export honors whatever the
// user has filtered to. A plain anchor with `download` triggers the browser
// download without navigating away from the queue.

// Tap target: `TAP_MD`, per the SHARED COMPONENTS rule in lib/ui/tap-target.ts.
// It sits directly beside ColumnControls in the same always-visible queue
// toolbar and carried the identical `px-3 py-1.5 text-sm` = 34px box, so
// sizing one and not the other would leave the toolbar half-swept — the exact
// miss #981 made by measuring only the part it had just written.

import { useSearchParams } from 'next/navigation'
import { flushPendingUrlDrafts } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function ExportCsvButton({
  exportPath,
  label = 'Export CSV',
}: {
  /** Absolute path to the export route, e.g.
   *  '/dashboard/admin/audit-log/export'. */
  exportPath: string
  label?: string
}) {
  const sp = useSearchParams()
  const qs = sp?.toString() ?? ''
  const href = qs ? `${exportPath}?${qs}` : exportPath
  const { readParams } = useUrlParams()

  // The committed URL lags a just-typed search and a just-picked filter, so the followed href is set at click time.
  // Every click: React leaves an href alone while its prop is unchanged.
  function followLatestFilters(e: React.MouseEvent<HTMLAnchorElement>) {
    flushPendingUrlDrafts()
    const latest = readParams().toString()
    e.currentTarget.href = latest ? `${exportPath}?${latest}` : exportPath
  }

  return (
    <a
      href={href}
      onClick={followLatestFilters}
      download
      className={`inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD}`}
      title="Download the current filtered view as a CSV (opens in Excel / Google Sheets)"
    >
      <span aria-hidden="true">⬇</span>
      {label}
    </a>
  )
}
