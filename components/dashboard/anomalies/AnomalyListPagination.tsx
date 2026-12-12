'use client'
// components/dashboard/anomalies/AnomalyListPagination.tsx
// Thin client wrapper around PaginationFooter for the anomaly drill-down pages.
// Reads the current URL to build prev/next hrefs, and handles per-page changes
// without a full page reload. AnomalyListPage (server) renders this below the
// table so the RSC boundary is clean — no function props cross the server→client
// boundary; the component receives only serializable numbers.

import { useUrlParams } from '@/lib/use-url-params'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'

type Props = {
  page: number
  perPage: number
  total: number
}

export function AnomalyListPagination({ page, perPage, total }: Props) {
  const { writeParams, hrefWith } = useUrlParams()

  function buildHref(overrides: Record<string, string>): string {
    return hrefWith((next) => {
      for (const [k, v] of Object.entries(overrides)) {
        next.set(k, v)
      }
    })
  }

  const prevHref = page > 1 ? buildHref({ page: String(page - 1) }) : null
  const lastPage = Math.ceil(total / perPage)
  const nextHref = page < lastPage ? buildHref({ page: String(page + 1) }) : null

  function onPerPageChange(n: number) {
    // Reset to page 1 when changing per-page size.
    writeParams((sp) => {
      sp.set('per_page', String(n))
      sp.set('page', '1')
    }, { push: true })
  }

  return (
    <PaginationFooter
      page={page}
      perPage={perPage}
      total={total}
      prevHref={prevHref}
      nextHref={nextHref}
      onPerPageChange={onPerPageChange}
    />
  )
}
