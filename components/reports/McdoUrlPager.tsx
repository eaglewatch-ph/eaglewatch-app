// "Showing a–b of n" + Prev / page numbers / Next for a URL-driven list (the page number lives in `?page=`, so a deep link, the
// back button and a reload all land on the same rows). Server-safe: plain links, no hooks, nothing but strings crosses in.
import Link from 'next/link'
import { pageNumberItems } from '@/lib/ui/page-numbers'
import { TAP_MD } from '@/lib/ui/tap-target'
import { pagerHref } from '@/lib/mcdo-form/routes'
import PageSizeSelect from '@/components/PageSizeSelect'
import { cn } from '@/lib/utils'

const BTN = 'inline-flex items-center justify-center rounded border px-2 py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-blue-500'

export default function McdoUrlPager({ page, perPage, total, basePath, params = {}, alwaysShowNav = false, sizeOptions }: {
  page: number
  perPage: number
  total: number
  basePath: string
  /** Query parameters to keep on every link (the list or the reason filter); `page` is added by the pager. */
  params?: Record<string, string | null | undefined>
  /** Opt-in: show Prev / page numbers / Next (disabled) even when everything fits on one page. Default: hidden then. */
  alwaysShowNav?: boolean
  /** Opt-in: a "Rows per page" picker with these sizes, written to `?size=` (page resets to 1, other params stay). Default: none. */
  sizeOptions?: number[]
}) {
  if (total <= 0) return null
  const pageCount = Math.max(1, Math.ceil(total / perPage))
  const current = Math.min(Math.max(page, 1), pageCount)
  const from = (current - 1) * perPage + 1
  const to = Math.min(total, current * perPage)
  const href = (p: number) => pagerHref(basePath, params, p)
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600">
      <div>
        Showing <span className="font-medium tabular-nums">{from}</span>–<span className="font-medium tabular-nums">{to}</span> of <span className="font-medium tabular-nums">{total}</span>
      </div>
      {sizeOptions && (
        <label className="flex items-center gap-2">
          Rows per page
          <PageSizeSelect value={perPage} options={sizeOptions} param="size" />
        </label>
      )}
      {(pageCount > 1 || alwaysShowNav) && (
        <nav aria-label="Pages" className="flex flex-wrap items-center gap-1">
          {current > 1
            ? <Link href={href(current - 1)} className={cn(BTN, TAP_MD, 'border-gray-300 hover:bg-white')}>← Prev</Link>
            : <span aria-disabled="true" className={cn(BTN, TAP_MD, 'cursor-not-allowed border-gray-200 text-gray-400')}>← Prev</span>}
          {pageNumberItems(current, pageCount).map((item) => (typeof item === 'number'
            ? (
              <Link
                key={item} href={href(item)} aria-label={`Page ${item}`} aria-current={item === current ? 'page' : undefined}
                className={cn(BTN, TAP_MD, 'min-w-[2rem] tabular-nums', item === current ? 'border-blue-300 bg-blue-50 font-semibold text-blue-800' : 'border-gray-300 hover:bg-white')}
              >
                {item}
              </Link>
            )
            : <span key={item} aria-hidden="true" className="px-1 text-gray-400">…</span>))}
          {current < pageCount
            ? <Link href={href(current + 1)} className={cn(BTN, TAP_MD, 'border-gray-300 hover:bg-white')}>Next →</Link>
            : <span aria-disabled="true" className={cn(BTN, TAP_MD, 'cursor-not-allowed border-gray-200 text-gray-400')}>Next →</span>}
        </nav>
      )}
    </div>
  )
}
