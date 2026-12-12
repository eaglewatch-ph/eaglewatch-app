'use client'

import { useEffect, useState } from 'react'
import { Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import { MS_PAGE_SIZES, MS_TABS } from '@/lib/master-sheet/page-params'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const SEARCH_DEBOUNCE_MS = 300

/** The name search of a list tab: types freely, then (300 ms after the last key) writes ?q and goes back to page 1. */
export function ListSearch({ q, tab }: { q: string; tab: string }) {
  const { readParams, writeParams } = useUrlParams()
  const [value, setValue] = useState(q)
  // "Clear search" (or Back) changes the URL's q under the box: show it. A q this box sent itself comes back with the page's data, seconds later, when more
  // has been typed: that one is skipped (with every send before it), or it would overwrite the draft and cancel the search for it.
  const [seen, setSeen] = useState(q)
  const [sent, setSent] = useState<string[]>([])
  if (seen !== q) {
    setSeen(q)
    const at = sent.indexOf(q)
    if (at >= 0) setSent(sent.slice(at + 1))
    else {
      setSent([])
      setValue(q)
    }
  }
  useEffect(() => {
    // The server reads the first 100 characters of the trimmed text and trims again (parseMsParams): send and record that, so the answer is recognised as this box's own.
    const next = value.trim().slice(0, 100).trim()
    if (next === q) return
    const t = setTimeout(() => {
      // A tab click has already moved the pending URL to the new tab, but this box stays mounted until that page arrives: its search must not follow the click (a tab change starts with no search).
      const pendingTab = readParams().get('tab')
      // (An unknown ?tab, such as an old bookmark, is not a tab click: the page fell back to a real tab, so it is ignored here.)
      if (pendingTab && (MS_TABS as readonly string[]).includes(pendingTab) && pendingTab !== tab) return
      setSent((l) => (l[l.length - 1] === next ? l : [...l, next]))
      writeParams((sp) => {
        if (next) sp.set('q', next)
        else sp.delete('q')
        sp.set('page', '1')
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [value, q, tab, readParams, writeParams])
  return (
    <div className="relative max-w-md">
      <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input type="search" aria-label="Search sheet row or detachment" placeholder="Search sheet row or detachment" value={value} onChange={(e) => setValue(e.target.value)} className={cn(TAP_MD, 'pl-9 md:h-9')} />
    </div>
  )
}

/** PaginationFooter (25 per page by default; sizes 10 / 25 / 50 / 100) wired to ?page and ?per_page; every change navigates without scrolling the page away. */
export function ListPagination({ page, perPage, total }: { page: number; perPage: number; total: number }) {
  const { writeParams, hrefWith } = useUrlParams()
  const lastPage = Math.max(1, Math.ceil(total / perPage))
  const hrefFor = (n: number) => hrefWith((sp) => { sp.set('page', String(n)) })
  return (
    <PaginationFooter
      page={page}
      perPage={perPage}
      total={total}
      prevHref={page > 1 ? hrefFor(page - 1) : null}
      nextHref={page < lastPage ? hrefFor(page + 1) : null}
      perPageOptions={[...MS_PAGE_SIZES]}
      alwaysShow={total > MS_PAGE_SIZES[0]}
      onPerPageChange={(n) => writeParams((sp) => { sp.set('per_page', String(n)); sp.set('page', '1') }, { push: true })}
      onPageSelect={(n) => writeParams((sp) => { sp.set('page', String(n)) }, { push: true })}
    />
  )
}
