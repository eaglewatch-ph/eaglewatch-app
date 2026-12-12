'use client'

import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'

export const RECON_PER_PAGE_OPTIONS = [25, 50, 100]
export const RECON_DEFAULT_PER_PAGE = 25

/** Numbered pager for every Reconcile list (the shared PaginationFooter). Render it above and below a long list. */
export default function ReconcilePager({ page, perPage, total, setPage, setPerPage, position }: {
  page: number; perPage: number; total: number
  setPage: (p: number) => void; setPerPage: (n: number) => void
  position: 'top' | 'bottom'
}) {
  const pages = Math.max(1, Math.ceil(total / perPage))
  // Nothing to page through: every size option is at least the smallest one.
  if (total <= RECON_PER_PAGE_OPTIONS[0]) return null
  return (
    <div data-testid={`recon-pager-${position}`} className="my-2 overflow-hidden rounded-md border border-gray-200">
      <PaginationFooter
        page={page}
        perPage={perPage}
        total={total}
        // The footer takes hrefs; ours are page numbers handed straight back to onNavigate.
        prevHref={page > 1 ? String(page - 1) : null}
        nextHref={page < pages ? String(page + 1) : null}
        perPageOptions={RECON_PER_PAGE_OPTIONS}
        onPerPageChange={setPerPage}
        onPageSelect={setPage}
        onNavigate={(href) => setPage(Number(href))}
        alwaysShow
      />
    </div>
  )
}
