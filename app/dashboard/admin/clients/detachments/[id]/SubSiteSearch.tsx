'use client'

// "Can't find a site?" under the Add sub-detachments picker: type a name or city, get every matching site with the one
// reason it can't be added (or "in the list above"), each linking to the page holding the blocking setting. The reasons
// come from the server (searchSubSites -> explainSubSite), which also carries the gates; this only shows them.

import { useEffect, useId, useState } from 'react'
import Link from 'next/link'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { searchSubSites, type SiteSearchRow } from './sub-detachment-actions'

const DEBOUNCE_MS = 300
const MIN_QUERY_LEN = 2

/** `candidateIds`: everything the picker offers; `visibleIds`: what the checklist renders now (its filter may hide some). */
export default function SubSiteSearch({ mainId, candidateIds, visibleIds, renderKey }: {
  mainId: string; candidateIds: ReadonlySet<string>; visibleIds: ReadonlySet<string>
  /** The page's render key: a refresh that changes only the main's own status (reactivated) still re-runs the search. */
  renderKey?: string
}) {
  const inputId = useId()
  const [q, setQ] = useState('')
  const [rows, setRows] = useState<SiteSearchRow[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // A link/unlink refresh changes who is offered: re-run so a shown verdict never outlives the data it was read from.
  const offered = [...candidateIds].join(',')
  useEffect(() => {
    const term = q.trim()
    if (term.length < MIN_QUERY_LEN) { setRows(null); setErr(null); setLoading(false); return }
    let stale = false
    setLoading(true)
    const t = setTimeout(async () => {
      try {
        const res = await searchSubSites(mainId, term)
        if (stale) return
        if (res.ok) { setRows(res.rows); setErr(null) } else { setRows(null); setErr(res.error) }
      } catch (e) {
        if (stale || isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'sub-detachments:site-search')
        setRows(null)
        setErr(actionFailureText(e, failedText('Search')))
      } finally {
        if (!stale) setLoading(false)
      }
    }, DEBOUNCE_MS)
    return () => { stale = true; clearTimeout(t) }
  }, [q, mainId, offered, renderKey])

  return (
    <div className="space-y-2 border-t border-gray-100 pt-3">
      <label htmlFor={inputId} className="text-sm font-medium text-gray-800">Can’t find a site?</label>
      <input
        id={inputId}
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search any site by name or city"
        aria-describedby={`${inputId}-hint`}
        className={cn(TAP_MD, 'w-full rounded-lg border border-gray-300 px-3 text-base md:text-sm')}
      />
      <p id={`${inputId}-hint`} className="text-xs text-gray-500">
        Shows why a site isn’t in the list above. Up to 20 matches.
      </p>
      <div aria-live="polite">
        {loading && <p className="text-sm text-gray-500">Searching…</p>}
        {!loading && err && <p role="alert" className="text-sm text-rose-700">{err}</p>}
        {!loading && !err && rows && rows.length === 0 && <p className="text-sm text-gray-500">No site matches.</p>}
      </div>
      {!loading && !err && rows && rows.length > 0 && (
        <ul aria-label="Matching sites" className="divide-y divide-gray-100 rounded-lg border border-gray-200 text-sm">
          {rows.map((r) => (
            <li key={r.id} className="space-y-0.5 px-3 py-2">
              <p className="font-medium text-gray-900">
                {r.name}
                {r.city && <span className="ml-2 text-xs font-normal text-gray-500">{r.city}</span>}
              </p>
              <p className="text-gray-700">
                {/* A site the server calls eligible but the list above doesn't hold (a stale tab): say so, never "above". */}
                {r.kind === 'listed' && !candidateIds.has(r.id)
                  ? 'It can be added, but this list is out of date — reload the page to see it.'
                  : r.kind === 'listed' && !visibleIds.has(r.id)
                  ? 'It’s in the list above, but the filter there is hiding it — clear that filter to see it.'
                  : r.text}
                {r.href && r.linkLabel && (
                  <>
                    {' '}
                    <Link href={r.href} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-600 hover:underline')}>
                      {r.linkLabel}
                    </Link>
                  </>
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
