/**
 * "What changed in this update": a native <details> under "Last updated". The server passes only the items for
 * this viewer's audience (a guard's page never carries a supervisor line) and decides whether to show it at all.
 * Server component: no state, no storage, no clock.
 */
import Link from 'next/link'
import { ChevronDown } from 'lucide-react'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export interface GuideChangeLine {
  text: string
  sectionId?: string
}

const GUIDE_PATH = '/dashboard/reports/guard/guide'

export function GuideChanges({ items, query }: { items: readonly GuideChangeLine[]; query: string }) {
  if (items.length === 0) return null
  return (
    <details className="group max-w-xl rounded-lg border border-gray-200 bg-white text-sm text-gray-700">
      <summary
        className={`flex cursor-pointer items-center px-3 font-medium text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_ALWAYS}`}
      >
        What changed in this update
        <ChevronDown aria-hidden="true" className="ml-auto h-4 w-4 text-gray-500 transition-transform group-open:rotate-180" />
      </summary>
      <ul className="list-disc space-y-1.5 py-2 pl-8 pr-3">
        {items.map((item) => (
          <li key={item.text}>
            {item.sectionId ? (
              <Link
                href={`${GUIDE_PATH}/${item.sectionId}${query}`}
                className="font-medium text-blue-600 underline md:hover:text-blue-800"
              >
                {item.text}
              </Link>
            ) : (
              item.text
            )}
          </li>
        ))}
      </ul>
    </details>
  )
}
