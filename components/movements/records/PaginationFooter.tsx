// components/movements/records/PaginationFooter.tsx
//
// Shared pager for movement records tables. Server-compatible (no hooks) —
// used as-is by the admin Records page and, prefixed with `mv_`, by the
// supervisors-portal Movements tab.

import Link from 'next/link'
import PageSizeSelect from '@/components/PageSizeSelect'
import { buildHrefWithParams } from '@/lib/ui/build-href'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function PaginationFooter({
  page,
  pageSize,
  totalPages,
  total,
  from,
  rawParams,
  basePath,
  paramPrefix = '',
  pageSizeOptions,
}: {
  page: number
  pageSize: number
  totalPages: number
  total: number
  from: number
  /** The FULL raw searchParams object (both tables' keys) so links preserve sibling state. */
  rawParams: Record<string, string | undefined>
  basePath: string
  paramPrefix?: string
  pageSizeOptions: number[]
}) {
  const buildHref = (overrides: Record<string, string | undefined>) =>
    buildHrefWithParams(basePath, rawParams, overrides)

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-gray-500">
      <p>
        {total === 0
          ? '0'
          : `${from + 1}–${Math.min(from + pageSize, total)}`}{' '}
        of {total.toLocaleString()}
      </p>
      <div className="flex items-center gap-2">
        <label className="text-xs">Rows per page</label>
        <PageSizeSelect
          value={pageSize}
          options={pageSizeOptions}
          param={`${paramPrefix}pageSize`}
          pageParam={`${paramPrefix}page`}
          // Per-page memory (localStorage), scoped by page + sibling-table
          // prefix (the supervisors-portal instance shares one path between
          // an `mv_`-prefixed movements table and a `rq_`-prefixed requests
          // table — the prefix keeps their saved sizes independent).
          persistKey={`gm:per-page:${basePath}${paramPrefix ? `:${paramPrefix}` : ''}`}
        />
        {page > 1 ? (
          <Link
            href={buildHref({ [`${paramPrefix}page`]: String(page - 1) })}
            scroll={false}
            className={`px-3 py-1.5 text-sm border border-gray-300 rounded-md hover:bg-gray-50 text-gray-700 ${TAP_MD} block`}
          >
            ← Prev
          </Link>
        ) : (
          <span className="px-3 py-1.5 text-sm border border-gray-200 rounded-md text-gray-300">
            ← Prev
          </span>
        )}
        <span className="tabular-nums">
          Page {Math.min(page, totalPages)} of {totalPages}
        </span>
        {page < totalPages ? (
          <Link
            href={buildHref({ [`${paramPrefix}page`]: String(page + 1) })}
            scroll={false}
            className={`px-3 py-1.5 text-sm border border-gray-300 rounded-md hover:bg-gray-50 text-gray-700 ${TAP_MD} block`}
          >
            Next →
          </Link>
        ) : (
          <span className="px-3 py-1.5 text-sm border border-gray-200 rounded-md text-gray-300">
            Next →
          </span>
        )}
      </div>
    </div>
  )
}
