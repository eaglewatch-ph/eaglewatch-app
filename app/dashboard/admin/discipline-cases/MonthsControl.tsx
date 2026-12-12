'use client'

import { usePathname, useSearchParams } from 'next/navigation'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const OPTS = [3, 6, 12, 24]

/**
 * The "past N months" window selector. Changing the window IS a real navigation
 * (the server page refetches the new window), but it preserves the workbench
 * filter params (tab/q/status/source/det/sup) that CaseExplorer mirrors into
 * the URL — so switching the window never silently drops an active filter.
 *
 * Client component so it reads the LIVE query string via useSearchParams, which
 * updates when CaseExplorer pushes filter changes through history.replaceState.
 */
export function MonthsControl({ months }: { months: number }) {
  const pathname = usePathname()
  const sp = useSearchParams()
  const hrefFor = (m: number) => {
    const params = new URLSearchParams(sp?.toString() ?? '')
    params.set('months', String(m))
    return `${pathname}?${params.toString()}`
  }
  return (
    <div className="inline-flex rounded-lg border p-0.5 text-sm">
      {OPTS.map((m) => (
        <a
          key={m}
          href={hrefFor(m)}
          className={cn(TAP_MD, 'inline-flex items-center', `px-2.5 py-1 rounded-md ${m === months ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-50'}`)}
        >
          {m}m
        </a>
      ))}
    </div>
  )
}
