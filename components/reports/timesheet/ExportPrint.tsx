// Two quiet links: the file and the printable page of what is on screen. `query` is the page's filters as its address carries them
// (filtersToParams), without the question mark.
import Link from 'next/link'
import { Download, Printer } from 'lucide-react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const BASE = '/dashboard/reports/securityassistant/mcdonalds/daily-time-record'
const LINK = cn(TAP_MD, 'inline-flex items-center gap-1 text-link underline')

export default function ExportPrint({ query }: { query: string }) {
  const search = query ? `?${query}` : ''
  return (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      {/* A route handler, not a page: a plain link, never prefetched. */}
      <a href={`${BASE}/export${search}`} className={LINK}>
        <Download aria-hidden="true" className="size-4 shrink-0" />
        Export CSV
      </a>
      <Link href={`${BASE}/print${search}`} prefetch={false} target="_blank" className={LINK}>
        <Printer aria-hidden="true" className="size-4 shrink-0" />
        Print (new tab)
      </Link>
    </p>
  )
}
