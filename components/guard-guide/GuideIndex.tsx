'use client'

/**
 * The guide's topic list with live search. The server passes plain strings only (one flattened search text per
 * section the viewer may read), so no supervisor text is in a guard's page. `query` is the preview query
 * (`?audience=guard` or '') carried on every link. `topicHref` (the offline reader) turns every link into a plain
 * `<a href>`: next/link would swallow the click with pushState, which fires no hashchange/popstate there.
 */
import { useId, useMemo, useState } from 'react'
import Link from 'next/link'
import { ChevronRight, Search, X } from 'lucide-react'
import type { Audience } from '@/lib/guard-guide/guard-guide'
import { groupByAudience } from '@/lib/guard-guide/groups'
import { SUPERVISOR_GUIDE_ANCHOR_ID } from '@/lib/guard-guide/paths'
import { matchSections, topicsWithTemplates, type SearchItem } from '@/lib/guard-guide/search'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { GuideIcon } from './icons'

export interface GuideIndexItem extends SearchItem {
  audience: Audience
  icon: string
  /** Titles of the message templates in the topic (from the audience-filtered section; empty for most). */
  templates?: readonly string[]
}

const GUIDE_PATH = '/dashboard/reports/guard/guide'

// The supervisor audience's region carries SUPERVISOR_GUIDE_ANCHOR_ID: the supervisor and SA sidebar entries link to
// SUPERVISOR_GUIDE_HREF (both in lib/guard-guide/paths.ts). Guards never get that group, so the id does not exist on their page.

function topicCount(n: number): string {
  return n === 1 ? '1 topic matches' : `${n} topics match`
}

function TopicCard({
  item,
  query,
  snippet,
  showTemplates,
  topicHref,
}: {
  item: GuideIndexItem
  query: string
  snippet?: string
  showTemplates?: boolean
  topicHref?: (id: string) => string
}) {
  const Anchor = topicHref ? 'a' : Link
  return (
    <li className="h-full">
      <Anchor
        href={topicHref ? topicHref(item.id) : `${GUIDE_PATH}/${item.id}${query}`}
        className={`flex h-full items-start gap-3 rounded-xl border border-gray-200 bg-white p-3 shadow-sm transition-colors active:bg-gray-50 md:hover:border-blue-300 md:hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_ALWAYS}`}
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-700">
          <GuideIcon name={item.icon} className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-base font-semibold text-gray-900">{item.title}</span>
          <span className="block text-sm text-gray-600">{item.summary}</span>
          {showTemplates && item.templates && item.templates.length > 0 && (
            <span className="mt-1 block text-sm text-gray-700">
              {item.templates.map((t) => (
                <span key={t} className="block">
                  Template: {t}
                </span>
              ))}
            </span>
          )}
          {snippet && <span className="mt-1 block text-xs text-gray-500">{snippet}</span>}
        </span>
        <ChevronRight aria-hidden="true" className="mt-2.5 h-5 w-5 shrink-0 text-gray-400" />
      </Anchor>
    </li>
  )
}

export function GuideIndex({
  items,
  query,
  topicHref,
}: {
  items: readonly GuideIndexItem[]
  query: string
  topicHref?: (id: string) => string
}) {
  const [term, setTerm] = useState('')
  const inputId = useId()
  const [templatesOnly, setTemplatesOnly] = useState(false)
  const toggleId = useId()
  // The toggle narrows the pool first; the search then runs inside it, so the two work together.
  const pool = useMemo(() => (templatesOnly ? topicsWithTemplates(items) : items), [templatesOnly, items])
  const hits = useMemo(() => matchSections(term, pool), [term, pool])
  const snippets = useMemo(() => new Map(hits.map((h) => [h.id, h.snippet])), [hits])
  // Headings follow the viewer's full list (not just the hits), so a search keeps the group layout and only
  // drops the groups it empties.
  const { groups, count } = useMemo(() => {
    const ids = new Set(hits.map((h) => h.id))
    const kept = groupByAudience(items)
      .map((g) => ({ ...g, items: g.items.filter((i) => ids.has(i.id)) }))
      .filter((g) => g.items.length > 0)
    return { groups: kept, count: kept.reduce((n, g) => n + g.items.length, 0) }
  }, [hits, items])
  const searching = term.trim() !== ''
  const filtering = searching || templatesOnly
  const hasContacts = items.some((i) => i.id === 'contacts')
  const Anchor = topicHref ? 'a' : Link

  return (
    <div className="space-y-5">
      <div>
        <label htmlFor={inputId} className="mb-1 block text-sm font-medium text-gray-700">
          Search the guide
        </label>
        <div className="relative max-w-xl">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
          <input
            id={inputId}
            type="search"
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && term !== '') {
                e.preventDefault()
                setTerm('')
              }
            }}
            placeholder="e.g. AWOL, leave, sound-off"
            autoComplete="off"
            enterKeyHint="search"
            className="h-11 w-full touch-manipulation rounded-lg border border-gray-300 bg-white pl-10 pr-11 text-base text-gray-900 placeholder:text-gray-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 [&::-webkit-search-cancel-button]:appearance-none"
          />
          {term !== '' && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setTerm('')}
              className={`absolute right-0 top-1/2 inline-flex -translate-y-1/2 items-center justify-center rounded-lg text-gray-500 active:bg-gray-100 md:hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_ICON_ALWAYS}`}
            >
              <X aria-hidden="true" className="h-5 w-5" />
            </button>
          )}
        </div>
        <p aria-live="polite" className="sr-only">
          {filtering ? (count === 0 ? 'No topics match' : topicCount(count)) : ''}
        </p>
        <div className="mt-2">
          <label htmlFor={toggleId} className={`inline-flex cursor-pointer items-center gap-2 text-sm font-medium text-gray-700 ${TAP_ALWAYS}`}>
            <input
              id={toggleId}
              type="checkbox"
              checked={templatesOnly}
              onChange={(e) => setTemplatesOnly(e.target.checked)}
              className="h-5 w-5 rounded border-gray-300 text-blue-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
            />
            Message templates only
          </label>
        </div>
      </div>

      {count === 0 ? (
        <div className="rounded-xl border border-dashed border-gray-300 bg-white p-6 text-center">
          <p className="text-base font-semibold text-gray-900">
            {searching ? `No topic matches “${term.trim()}”.` : 'No topic has a message template.'}
          </p>
          <p className="mt-1 text-sm text-gray-600">
            {templatesOnly && 'Switch off “Message templates only” to see every topic. '}
            Try “AWOL”, “leave” or “sound-off”
            {hasContacts && (
              <>
                , or open{' '}
                <Anchor
                  href={topicHref ? topicHref('contacts') : `${GUIDE_PATH}/contacts${query}`}
                  className={`inline-flex items-center font-medium text-blue-600 underline md:hover:text-blue-800 ${TAP_ALWAYS}`}
                >
                  Contacts
                </Anchor>
              </>
            )}
            .
          </p>
        </div>
      ) : (
        groups.map((g) => {
          const headingId = `guide-group-${g.audience}`
          const list = (
            <ul className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
              {g.items.map((item) => (
                <TopicCard
                  key={item.id}
                  item={item}
                  query={query}
                  snippet={snippets.get(item.id)}
                  showTemplates={templatesOnly}
                  topicHref={topicHref}
                />
              ))}
            </ul>
          )
          const anchorId = g.audience === 'supervisor' ? SUPERVISOR_GUIDE_ANCHOR_ID : undefined
          return g.heading ? (
            <section key={g.audience} id={anchorId} aria-labelledby={headingId} className="scroll-mt-20 space-y-3">
              <div>
                <h2 id={headingId} className="text-lg font-semibold text-gray-900">
                  {g.heading}
                </h2>
                {g.caption && <p className="text-sm text-gray-600">{g.caption}</p>}
              </div>
              {list}
            </section>
          ) : (
            <div key={g.audience} id={anchorId} className="scroll-mt-20">
              {list}
            </div>
          )
        })
      )}
    </div>
  )
}
