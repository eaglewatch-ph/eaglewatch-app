'use client'

import { useEffect, useState } from 'react'

export function useTableState<T>(
  rows: T[],
  { pageSize = 10, expanded = false }: { pageSize?: number; expanded?: boolean } = {},
) {
  const [page, setPage] = useState(1)
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))

  useEffect(() => {
    if (page > totalPages) setPage(totalPages)
  }, [page, totalPages])

  useEffect(() => {
    if (expanded) setPage(1)
  }, [expanded])

  const start = (page - 1) * pageSize
  const displayed = expanded ? rows : rows.slice(start, start + pageSize)
  return { displayed, page, setPage, totalPages }
}
