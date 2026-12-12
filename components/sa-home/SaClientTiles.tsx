'use client'
import Link from 'next/link'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

const LABEL: Record<string, string> = { all: 'All', McDonalds: "McDonald's", 'Planet Sports': 'Planet Sports', Other: 'Other' }

export default function SaClientTiles({ clients, selected }: { clients: string[]; selected: string }) {
  const { hrefWith } = useUrlParams()
  const tiles = ['all', ...clients]
  function hrefFor(c: string) {
    return hrefWith((params) => {
      if (c === 'all') params.delete('client')
      else params.set('client', c)
    })
  }
  return (
    <nav aria-label="Client filter" className="flex flex-wrap gap-1.5">
      {tiles.map((c) => {
        const active = c === selected
        return (
          <Link key={c} href={hrefFor(c)} aria-current={active ? 'page' : undefined}
            // a Link is a non-replaced inline box — inline-flex makes min-height apply.
            className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-medium transition-colors ${TAP_ALWAYS} ${active ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
            {LABEL[c] ?? c}
          </Link>
        )
      })}
    </nav>
  )
}
