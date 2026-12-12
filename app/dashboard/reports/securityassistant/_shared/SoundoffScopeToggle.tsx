'use client'

import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { TAP_MD } from '@/lib/ui/tap-target'

// Head-SA "My stores / All <client>" switch on the per-client Sound-off pages. `mine` is read by the
// SERVER page (it narrows which stores are loaded), so each side is a real <Link> navigation, never a
// shallow History write (a shallow write of a server-read param moves the URL without re-rendering).
// Every other query param (the date, today and any future one) is carried over; only `mine` changes.
export default function SoundoffScopeToggle({
  isHead, mine, allLabel,
}: {
  isHead: boolean
  mine: boolean
  /** "All Planet Sports" / "All McDonald's" */
  allLabel: string
}) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  if (!isHead) return null

  const hrefFor = (wantMine: boolean) => {
    const next = new URLSearchParams(searchParams?.toString() ?? '')
    if (wantMine) next.set('mine', '1')
    else next.delete('mine')
    const qs = next.toString()
    return qs ? `${pathname}?${qs}` : pathname
  }

  const base = `inline-flex items-center px-3 py-1.5 text-sm font-medium rounded-lg border ${TAP_MD}`
  const on = 'bg-white text-slate-900 border-white'
  const off = 'bg-slate-700 text-slate-200 border-slate-600 hover:bg-slate-600'

  return (
    <nav aria-label="Stores shown" className="flex items-center gap-1.5">
      <Link href={hrefFor(true)} aria-current={mine ? 'page' : undefined} className={`${base} ${mine ? on : off}`}>
        My stores
      </Link>
      <Link href={hrefFor(false)} aria-current={mine ? undefined : 'page'} className={`${base} ${mine ? off : on}`}>
        {allLabel}
      </Link>
    </nav>
  )
}
