import Link from 'next/link'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { Section } from '@/lib/guard-guide/guard-guide'
import { groupByAudience } from '@/lib/guard-guide/groups'
import { TAP_ALWAYS, TAP_LG } from '@/lib/ui/tap-target'

const GUIDE_PATH = '/dashboard/reports/guard/guide'

type Topic = Pick<Section, 'id' | 'audience' | 'title'>

/**
 * The right-hand topic list on wide screens (xl and up), grouped like the index, current topic marked.
 * `topics` is the viewer's own list, so nothing here names a section they cannot open.
 */
export function GuideTopicNav({ topics, currentId, query }: { topics: readonly Topic[]; currentId: string; query: string }) {
  const groups = groupByAudience(topics)
  return (
    <aside aria-label="Guide topics" className="hidden w-64 shrink-0 xl:block">
      <div className="sticky top-20 max-h-[calc(100dvh-6rem)] space-y-4 overflow-y-auto pr-1">
        {groups.map((g) => (
          <div key={g.audience}>
            {g.heading && <h2 className="mb-1 px-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{g.heading}</h2>}
            <ul className="space-y-0.5">
              {g.items.map((t) => {
                const current = t.id === currentId
                return (
                  <li key={t.id}>
                    <Link
                      href={`${GUIDE_PATH}/${t.id}${query}`}
                      aria-current={current ? 'page' : undefined}
                      className={`${TAP_LG} flex items-center rounded-lg px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                        current ? 'bg-blue-50 font-semibold text-blue-800' : 'text-gray-700 hover:bg-gray-100'
                      }`}
                    >
                      {t.title}
                    </Link>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </div>
    </aside>
  )
}

/** Previous and next topic within the viewer's own list order; the first has no Previous, the last no Next. */
export function GuidePrevNext({ topics, currentId, query }: { topics: readonly Topic[]; currentId: string; query: string }) {
  const i = topics.findIndex((t) => t.id === currentId)
  const prev = i > 0 ? topics[i - 1] : null
  const next = i >= 0 && i < topics.length - 1 ? topics[i + 1] : null
  if (!prev && !next) return null
  const card = `${TAP_ALWAYS} flex items-center gap-2 rounded-xl border border-gray-200 bg-white p-3 shadow-sm transition-colors active:bg-gray-50 md:hover:border-blue-300 md:hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500`
  return (
    <nav aria-label="Previous and next topic" className="grid gap-3 border-t border-gray-200 pt-4 sm:grid-cols-2">
      {prev ? (
        <Link href={`${GUIDE_PATH}/${prev.id}${query}`} rel="prev" className={card}>
          <ChevronLeft aria-hidden="true" className="h-5 w-5 shrink-0 text-gray-400" />
          <span className="min-w-0">
            <span className="block text-xs font-medium uppercase tracking-wide text-gray-500">Previous</span>
            <span className="block text-base font-semibold text-gray-900">{prev.title}</span>
          </span>
        </Link>
      ) : null}
      {next && (
        <Link href={`${GUIDE_PATH}/${next.id}${query}`} rel="next" className={`${card} justify-end text-right sm:col-start-2`}>
          <span className="min-w-0">
            <span className="block text-xs font-medium uppercase tracking-wide text-gray-500">Next</span>
            <span className="block text-base font-semibold text-gray-900">{next.title}</span>
          </span>
          <ChevronRight aria-hidden="true" className="h-5 w-5 shrink-0 text-gray-400" />
        </Link>
      )}
    </nav>
  )
}
