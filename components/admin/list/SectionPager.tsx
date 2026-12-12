// The pager under a list section whose page size is fixed by the server (Travel, Address fix, Address flags): real prev / next hrefs, no size choice.
'use client'

import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'

export default function SectionPager({ page, perPage, totalRows, prevHref, nextHref }: {
  page: number; perPage: number; totalRows: number; prevHref: string | null; nextHref: string | null
}) {
  // The footer renders nothing for a single page: no bordered wrapper then, or it shows as an empty strip.
  if (totalRows <= perPage && page <= 1) return null
  return (
    <div className="mt-3 overflow-hidden rounded-lg border">
      <PaginationFooter page={page} perPage={perPage} total={totalRows} prevHref={prevHref} nextHref={nextHref} perPageOptions={[perPage]} onPerPageChange={() => {}} />
    </div>
  )
}
