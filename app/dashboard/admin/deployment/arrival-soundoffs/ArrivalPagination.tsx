'use client'

// Thin client wrapper around the shared PaginationFooter for the Arrival
// Sound-offs dashboard. Builds prev/next hrefs + the per-page change handler
// from the current URL searchParams (the established pattern: PaginationFooter
// soft-navigates prev/next via router.push, and the parent owns per_page).

import { useUrlParams } from '@/lib/use-url-params'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'

export default function ArrivalPagination({
  page,
  perPage,
  total,
}: {
  page: number
  perPage: number
  total: number
}) {
  const { writeParams, hrefWith } = useUrlParams()

  function hrefForPage(p: number): string {
    return hrefWith((next) => {
      if (p <= 1) next.delete('page')
      else next.set('page', String(p))
    })
  }

  const lastPage = Math.max(1, Math.ceil(total / perPage))
  const prevHref = page > 1 ? hrefForPage(page - 1) : null
  const nextHref = page < lastPage ? hrefForPage(page + 1) : null

  function onPerPageChange(value: number) {
    writeParams((next) => {
      next.set('per_page', String(value))
      next.delete('page') // reset to page 1 on per-page change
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
      alwaysShow
    />
  )
}
