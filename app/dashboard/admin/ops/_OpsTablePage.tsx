// app/dashboard/admin/ops/_OpsTablePage.tsx
// Shared layout for the three ops drill-in pages (IDOF uncovered, DC
// missing, Orphan SA). Each page passes its own title, helper copy,
// column definitions, rows, and pagination links — the shell handles
// the rest (chrome, empty state, footer, pager).
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'

export type OpsTableColumn<Row> = {
  header: string
  cell: (row: Row) => React.ReactNode
  align?: 'left' | 'right'
}

type Props<Row> = {
  title: string
  helper: string                // one-liner under the title
  totalCount: number
  page: number
  pageSize: number
  rows: Row[]
  columns: OpsTableColumn<Row>[]
  rowAction: (row: Row) => { href: string; label: string }
  emptyMessage: string
  basePath: string              // /dashboard/admin/ops/dc-missing
}

export function OpsTablePage<Row>({
  title, helper, totalCount, page, pageSize, rows, columns,
  rowAction, emptyMessage, basePath,
}: Props<Row>) {
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))
  const start = totalCount === 0 ? 0 : (page - 1) * pageSize + 1
  const end = Math.min(page * pageSize, totalCount)

  const prevHref = page > 1 ? `${basePath}?page=${page - 1}` : null
  const nextHref = page < totalPages ? `${basePath}?page=${page + 1}` : null

  return (
    <div className={cn(WIDE_PAGE, 'py-4 md:py-6')}>
      <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-100">
          <h1 className="text-lg font-semibold text-gray-900">{title}</h1>
          <p className="text-xs text-gray-500 mt-1">{helper}</p>
          <p className="text-[11px] text-gray-400 mt-2">
            {totalCount === 0
              ? emptyMessage
              : `${totalCount.toLocaleString('en-PH')} row${totalCount === 1 ? '' : 's'} total · showing ${start.toLocaleString('en-PH')}–${end.toLocaleString('en-PH')}`}
          </p>
        </div>

        {totalCount === 0 ? (
          <p className="px-5 py-12 text-center text-sm text-gray-400">
            {emptyMessage}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50">
                <tr>
                  {columns.map((c, i) => (
                    <th
                      key={i}
                      className={`px-4 py-2 text-[11px] uppercase tracking-wide text-gray-500 font-semibold ${c.align === 'right' ? 'text-right' : 'text-left'}`}
                    >
                      {c.header}
                    </th>
                  ))}
                  <th className="px-4 py-2 text-right text-[11px] uppercase tracking-wide text-gray-500 font-semibold w-1">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => {
                  const action = rowAction(row)
                  return (
                    <tr key={i} className="border-t border-gray-100 hover:bg-gray-50">
                      {columns.map((c, j) => (
                        <td
                          key={j}
                          className={`px-4 py-2.5 text-xs text-gray-800 ${c.align === 'right' ? 'text-right' : 'text-left'}`}
                        >
                          {c.cell(row)}
                        </td>
                      ))}
                      <td className="px-4 py-2.5 text-right">
                        <Link
                          href={action.href}
                          className={cn(TAP_MD, 'inline-flex items-center md:inline text-xs font-medium text-blue-600 hover:text-blue-700')}
                        >
                          {action.label} →
                        </Link>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {totalCount > 0 && (
          <div className="px-5 py-3 border-t border-gray-100 bg-gray-50 flex items-center justify-between text-xs text-gray-600">
            <span>
              Page {page} of {totalPages}
            </span>
            <div className="flex items-center gap-3">
              {prevHref ? (
                <Link href={prevHref} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:text-blue-700 font-medium')}>
                  ← Previous
                </Link>
              ) : (
                <span className="text-gray-300">← Previous</span>
              )}
              {nextHref ? (
                <Link href={nextHref} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:text-blue-700 font-medium')}>
                  Next →
                </Link>
              ) : (
                <span className="text-gray-300">Next →</span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
