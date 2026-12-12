// app/dashboard/admin/deployment/expiring-files/overview/RankedDrill.tsx
'use client'

// Owns the league table's selection + its drill-down panel.
//
// Three problems this solves, all caused by selection previously being a
// `router.push('?sel=…')`:
//   1. SLOW — the whole Overview tab re-rendered server-side (8 loaders) for
//      one panel. Now only `loadDetachmentExpiredRows` runs.
//   2. NO FEEDBACK — the panel simply appeared some seconds later. Now the
//      row spins, the panel shows a skeleton, and the region is aria-busy.
//   3. SCROLL JUMP — the navigation tripped `app/dashboard/admin/loading.tsx`,
//      whose skeleton collapsed the page and threw the viewport to the top.
//      No navigation happens now; `?sel=` is kept in the URL with
//      history.replaceState so shared links still deep-link (page.tsx
//      server-renders the panel on first load — see `initialRows`).
//
// Fetched detachments are cached for the life of the page, so re-opening one
// is instant.

import Link from 'next/link'
import { useCallback, useRef, useState } from 'react'
import GuardDocGrid from '@/components/doc201/GuardDocGrid'
import { Skeleton } from '@/components/ui/skeleton'
import type { Doc201GridKey } from '@/lib/doc201/expiry'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'
import type { GuardDocRow } from '@/lib/doc201/portal-rows'
import { DOC201_OVERVIEW_DOC_ORDER } from '@/lib/doc201/doc-filter-views'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import RankedSection, { type RankedTargets } from './RankedSection'
import { loadDetachmentExpiredRows } from './drill-actions'
import { drillSiteName } from './renewed-site-link'
import type { RankedDetachmentRow } from './queries'
import { actionFailureText } from '@/lib/ui/failure-text'

/** Fixed retry text for a failed drill read: never exception text. */
const DRILL_UNAVAILABLE = 'Couldn’t load this detachment’s expired documents — try again.'

function DrillSkeleton() {
  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="flex items-center gap-3">
        <Skeleton className="size-9 rounded-full" />
        <Skeleton className="h-4 w-48" />
        <Skeleton className="ml-auto h-4 w-24" />
      </div>
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="size-9 rounded-full" />
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-16" />
          <Skeleton className="h-4 w-16" />
          <Skeleton className="ml-auto h-4 w-20" />
        </div>
      ))}
    </div>
  )
}

export default function RankedDrill({
  rows,
  unavailable = false,
  initialSelectedId,
  initialSelectedName = null,
  initialRows,
  initialUnavailable = false,
  typeIdByKey,
  targets = {},
  canEditTargets = false,
  saGroups,
  saGroupsError = false,
}: {
  rows: RankedDetachmentRow[]
  /** The ranking read failed (see RankedSection): nothing to rank, and it is never reported as "all current". */
  unavailable?: boolean
  /** `?sel=` on first load — its panel is server-rendered, so no client fetch. */
  initialSelectedId: string | null
  /** The `?sel=` site's name from the server, for a site that is not in the ranked rows (its last expired document was just renewed, so
   *  it has dropped off the league table): the panel title uses it instead of the generic word. */
  initialSelectedName?: string | null
  initialRows: GuardDocRow[] | null
  /** The server-side drill read for `?sel=` failed: show the retry box, not an empty or blank panel. */
  initialUnavailable?: boolean
  /** document_types.id per grid key — lets a type cell deep-link into All records. */
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
  /** Owner-set per-detachment backlog targets (§3e item 2) — passed straight
   *  through to the league table's "vs target" column and sort. */
  targets?: RankedTargets
  /** Viewer may edit targets — lets a "—" vs-target cell offer "Set". */
  canEditTargets?: boolean
  /** Chain stores' (client, SA) groups, plain data from the server (see RankedSection). */
  saGroups?: SaGroupMap
  /** The SA keys could not be loaded: the table stays flat and says so. */
  saGroupsError?: boolean
}) {
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId)
  const [cache, setCache] = useState<Record<string, GuardDocRow[]>>(
    () => (initialSelectedId && initialRows ? { [initialSelectedId]: initialRows } : {}),
  )
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(
    initialSelectedId && initialUnavailable ? DRILL_UNAVAILABLE : null,
  )
  const panelRef = useRef<HTMLDivElement>(null)
  // Guards against an out-of-order response overwriting a newer selection.
  const seq = useRef(0)

  const fetchRows = useCallback(async (id: string) => {
    const mine = ++seq.current
    setLoadingId(id)
    setError(null)
    try {
      // Server actions REJECT on failure (unlike supabase-js), so this await
      // needs the try/catch — an unhandled rejection here would blank the tab.
      const res = await loadDetachmentExpiredRows(id)
      if (seq.current !== mine) return
      if ('error' in res) setError(res.error)
      else setCache((c) => ({ ...c, [id]: res.expired }))
    } catch (e) {
      if (seq.current !== mine) return
      setError(actionFailureText(e, 'Could not reach the server. Check your connection and try again.'))
    } finally {
      if (seq.current === mine) setLoadingId(null)
    }
  }, [])

  const handleSelect = useCallback((id: string) => {
    const next = id === selectedId ? null : id
    setSelectedId(next)
    setError(null)

    // Keep `?sel=` shareable without a Next navigation (see header comment).
    const params = new URLSearchParams(window.location.search)
    if (next) params.set('sel', next)
    else params.delete('sel')
    const qs = params.toString()
    window.history.replaceState(null, '', qs ? `${window.location.pathname}?${qs}` : window.location.pathname)

    if (!next) {
      seq.current++ // cancel any in-flight response for the row just closed
      setLoadingId(null)
      return
    }
    if (!cache[next]) void fetchRows(next)
    // Bring the panel into view only when it is actually off-screen
    // ('nearest' is a no-op otherwise) — the app-wide row-expand idiom, see
    // components/admin/queue-page/StatusSection.tsx.
    requestAnimationFrame(() => {
      panelRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }, [selectedId, cache, fetchRows])

  const selName = selectedId ? drillSiteName(rows, selectedId, initialSelectedId, initialSelectedName) : null
  const drillRows = selectedId ? cache[selectedId] ?? null : null
  const isLoading = selectedId != null && loadingId === selectedId

  return (
    <div className="space-y-4">
      <RankedSection
        rows={rows}
        unavailable={unavailable}
        selectedId={selectedId}
        busyId={loadingId}
        onSelect={handleSelect}
        typeIdByKey={typeIdByKey}
        targets={targets}
        canEditTargets={canEditTargets}
        saGroups={saGroups}
        saGroupsError={saGroupsError}
      />

      {selectedId && (
        <div ref={panelRef} className="scroll-mt-4 space-y-2" aria-busy={isLoading}>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h3 className="text-sm font-semibold text-foreground">
              {selName} — expired documents
              {drillRows && !isLoading ? ` (${drillRows.length} guard${drillRows.length === 1 ? '' : 's'})` : ''}
            </h3>
            <Link
              href={`/dashboard/admin/deployment/expiring-files/detachment/${selectedId}`}
              className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link hover:underline')}
            >
              Full 201 picture →
            </Link>
          </div>

          {isLoading ? (
            <DrillSkeleton />
          ) : error ? (
            <div className="flex items-center justify-between gap-3 flex-wrap rounded-md border bg-danger-bg px-3 py-3 text-sm text-danger-fg">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void fetchRows(selectedId)}
                className={cn(TAP_MD, 'rounded-md border bg-card px-2.5 py-1.5 text-xs font-medium text-danger-fg hover:bg-muted')}
              >
                Try again
              </button>
            </div>
          ) : drillRows && drillRows.length === 0 ? (
            <p className="rounded-md border bg-muted px-3 py-4 text-sm text-muted-foreground">
              No expired documents for active guards here.
            </p>
          ) : drillRows ? (
            <GuardDocGrid
              rows={drillRows}
              emphasis="expired"
              isAdmin
              docKeys={DOC201_OVERVIEW_DOC_ORDER}
            />
          ) : null}
        </div>
      )}
    </div>
  )
}
