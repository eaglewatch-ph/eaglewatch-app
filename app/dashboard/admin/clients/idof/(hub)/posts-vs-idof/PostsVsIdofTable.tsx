'use client'

// app/dashboard/admin/clients/idof/posts-vs-idof/PostsVsIdofTable.tsx
//
// Client half of the Posts vs IDOF tab — page.tsx passes plain, already
// filtered+paginated data; every filter control here writes the URL and lets
// the server (page.tsx) re-filter/re-paginate, so this component owns no
// filtering logic of its own. Filters NAVIGATE (no `shallow: true`) because
// page.tsx reads every one of bucket/client/dar/q/page — a shallow write here
// would move the address bar without ever re-rendering the table.
import { Fragment, useState } from 'react'
import Link from 'next/link'
import { useUrlParams } from '@/lib/use-url-params'
import { useUrlDraft } from '@/lib/use-url-draft'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { WEEKDAYS, type Weekday } from '@/lib/post-proposals/types'
import type { SiteRow } from '@/lib/post-proposals/posts-vs-idof'
import type { DarFilter, SiteBucket } from '@/lib/post-proposals/posts-vs-idof-filter'

const BUCKET_LABEL: Record<SiteBucket, string> = {
  mismatch: 'Mismatch',
  matches: 'Matches',
  not_set_up: 'Not set up',
  no_idof: 'No IDOF',
}
const BUCKET_ORDER: SiteBucket[] = ['mismatch', 'matches', 'not_set_up', 'no_idof']
const DOW_SHORT: Record<Weekday, string> = { monday: 'Mon', tuesday: 'Tue', wednesday: 'Wed', thursday: 'Thu', friday: 'Fri', saturday: 'Sat', sunday: 'Sun' }

type Filters = { bucket: SiteBucket; client: string | null; dar: DarFilter; q: string }

type Props = {
  rows: SiteRow[]
  counts: Record<SiteBucket, number>
  clients: string[]
  filters: Filters
  page: number
  totalPages: number
  total: number
  emptyState: string
}

function detachmentHref(id: string) {
  return `/dashboard/admin/clients/detachments/${id}`
}
function postsHref(id: string) {
  return `/dashboard/admin/clients/detachments/${id}/posts`
}

function ActionCell({ row }: { row: SiteRow }) {
  if (row.openProposal) {
    return (
      <Link href={postsHref(row.id)} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>
        Open proposal →
      </Link>
    )
  }
  if (row.bucket === 'mismatch') {
    return (
      <Link href={`${postsHref(row.id)}?match=idof`} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>
        Draft a proposal to match →
      </Link>
    )
  }
  if (row.bucket === 'not_set_up') {
    // "not set up" as far as live coverage goes (the bucket itself doesn't
    // change), but a site with inactive posts on file and a permanent IDOF
    // in force can still be seeded via draftToMatchIdof — it never touches
    // the inactive rows, just reserves their codes — so point at the same
    // draft link the mismatch bucket uses instead of "Set up posts →".
    if (row.hasInactivePostsOnly && row.idofInForce) {
      return (
        <div className="flex flex-col gap-0.5">
          <Link href={`${postsHref(row.id)}?match=idof`} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>
            Draft a proposal to match →
          </Link>
          <span className="text-xs text-gray-400">all posts inactive</span>
        </div>
      )
    }
    return (
      <Link href={postsHref(row.id)} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>
        Set up posts →
      </Link>
    )
  }
  if (row.bucket === 'no_idof') {
    return <span className="text-gray-500">No permanent IDOF in force over the next 7 days.</span>
  }
  return <span className="text-gray-400">—</span>
}

function ProposalBadge({ status }: { status: SiteRow['openProposal'] }) {
  if (!status) return null
  const label = status === 'draft' ? 'Draft' : 'Submitted'
  const cls = status === 'draft' ? 'bg-gray-100 text-gray-700' : 'bg-amber-100 text-amber-800'
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', cls)}>{label}</span>
}

function ShiftDelta({ label, text }: { label: string; text: string }) {
  const ok = text === '✓'
  return (
    <span className={cn('text-xs', ok ? 'text-emerald-700' : 'text-amber-700')}>
      {label} {text}
    </span>
  )
}

function ExpandGrid({ row }: { row: SiteRow }) {
  return (
    <div className="overflow-x-auto">
      <div className="grid grid-cols-[auto_repeat(7,minmax(56px,1fr))] gap-x-3 gap-y-1 text-xs min-w-[560px] py-2">
        <div className="min-w-0 font-medium text-gray-500">Shift</div>
        {WEEKDAYS.map((w) => (
          <div key={w} className="min-w-0 font-medium text-gray-500 text-center">{DOW_SHORT[w]}</div>
        ))}
        {(['DS', 'NS'] as const).map((shift) => (
          <Fragment key={shift}>
            <div className="min-w-0 font-medium">{shift}</div>
            {WEEKDAYS.map((w) => {
              const cell = row.cmp.cells.find((c) => c.shift === shift && c.dow === w)
              if (!cell) return <div key={`${shift}-${w}`} className="min-w-0" />
              const over = cell.posts > cell.authorized
              const under = cell.posts < cell.authorized
              return (
                <div
                  key={`${shift}-${w}`}
                  className={cn('min-w-0 text-center tabular-nums', over ? 'text-rose-600' : under ? 'text-amber-600' : 'text-gray-700')}
                >
                  {cell.posts}/{cell.authorized}
                </div>
              )
            })}
          </Fragment>
        ))}
      </div>
    </div>
  )
}

function SiteRowCard({ row, expanded, onToggle }: { row: SiteRow; expanded: boolean; onToggle: () => void }) {
  return (
    <div className="border rounded-lg p-3 bg-white">
      <div className="flex items-start justify-between gap-2">
        <div>
          <Link href={detachmentHref(row.id)} className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-700 hover:underline')}>
            {row.name}
          </Link>
          <div className="text-xs text-gray-500">{row.client ?? '—'}</div>
        </div>
        <ProposalBadge status={row.openProposal} />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <ShiftDelta label="DS" text={row.cmp.summary.DS} />
        <ShiftDelta label="NS" text={row.cmp.summary.NS} />
        {row.temporaryPosts > 0 && <span className="text-xs text-gray-400">+{row.temporaryPosts} temporary</span>}
      </div>
      <div className="mt-2 flex items-center justify-between gap-2">
        <ActionCell row={row} />
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={`posts-vs-idof-grid-mobile-${row.id}`}
          aria-label={`${expanded ? 'Hide' : 'Show'} detail for ${row.name}`}
          onClick={onToggle}
          className={cn(TAP_MD, 'inline-flex items-center text-xs text-gray-500 hover:text-gray-700')}
        >
          {expanded ? 'Hide detail ▲' : 'Show detail ▼'}
        </button>
      </div>
      {expanded && (
        <div id={`posts-vs-idof-grid-mobile-${row.id}`}>
          <ExpandGrid row={row} />
        </div>
      )}
    </div>
  )
}

export function PostsVsIdofTable({ rows, counts, clients, filters, page, totalPages, total, emptyState }: Props) {
  const { writeParams } = useUrlParams()
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  function set(key: string, value: string | null) {
    writeParams((next) => {
      if (value == null || value === '') next.delete(key)
      else next.set(key, value)
      next.delete('page')
    }, { push: true })
  }

  function goToPage(p: number) {
    writeParams((next) => {
      if (p <= 1) next.delete('page')
      else next.set('page', String(p))
    }, { push: true })
  }

  // Debounced search box — commits (and resets `page`) 250ms after the last
  // keystroke, same convention as FilterBar.tsx's q/code fields. `set('q', …)`
  // already navigates + drops `page`, so `commit` reuses it directly.
  const qField = useUrlDraft(filters.q, (value) => set('q', value || null), { debounceMs: 250 })

  function toggle(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div>
      {/* Bucket chips */}
      <div className="flex flex-wrap gap-2 mb-3">
        {BUCKET_ORDER.map((b) => (
          <button
            key={b}
            type="button"
            aria-pressed={filters.bucket === b}
            onClick={() => set('bucket', b === 'mismatch' ? null : b)}
            className={cn(
              TAP_MD,
              'inline-flex items-center rounded-full border px-3 text-sm',
              filters.bucket === b ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50',
            )}
          >
            {BUCKET_LABEL[b]} · {counts[b]}
          </button>
        ))}
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-2 mb-4">
        {/* max-w-[12rem]: matches HistoryFilters.tsx's client/detachment selects
            (same clients/idof/ page family) — a `<select>` with no width cap
            renders as wide as its longest `<option>` text, which for a real
            client name overflowed the filter bar at 390px. */}
        <select
          aria-label="Filter by client"
          value={filters.client ?? ''}
          onChange={(e) => set('client', e.target.value || null)}
          className={cn(TAP_SELECT_MD, 'border border-gray-300 rounded-lg px-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 max-w-[12rem]')}
        >
          <option value="">All clients</option>
          {clients.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>

        <select
          aria-label="Filter by DAR enabled"
          value={filters.dar}
          onChange={(e) => set('dar', e.target.value === 'all' ? null : e.target.value)}
          className={cn(TAP_SELECT_MD, 'border border-gray-300 rounded-lg px-3 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 max-w-[12rem]')}
        >
          <option value="all">DAR: all</option>
          <option value="yes">DAR: enabled</option>
          <option value="no">DAR: disabled</option>
        </select>

        <input
          type="search"
          aria-label="Search sites"
          placeholder="Search site or client…"
          value={qField.draft}
          onChange={(e) => qField.setDraft(e.target.value)}
          className={cn(TAP_MD, 'border border-gray-300 rounded-lg px-3 text-sm min-w-0 flex-1 sm:flex-none sm:w-64 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
        />
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-gray-500 border rounded-lg p-6 text-center bg-white">{emptyState}</p>
      ) : (
        <>
          {/* Cards below md */}
          <div className="md:hidden space-y-3">
            {rows.map((row) => (
              <SiteRowCard key={row.id} row={row} expanded={expanded.has(row.id)} onToggle={() => toggle(row.id)} />
            ))}
          </div>

          {/* Table on md+ */}
          {/* `relative` keeps the sr-only toggle label inside this clipped box: an
              absolute child escapes an unpositioned overflow box and widens the
              page (the supervisors-portal TabBadge bug, 2026-10-06). */}
          <div className="relative hidden md:block bg-white rounded-xl border border-gray-200 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-xs text-gray-500">
                <tr>
                  <th scope="col" className="px-4 py-2">Site</th>
                  <th scope="col" className="px-4 py-2">Client</th>
                  <th scope="col" className="px-4 py-2">DS / NS Δ</th>
                  <th scope="col" className="px-4 py-2">Proposal</th>
                  <th scope="col" className="px-4 py-2">Action</th>
                  <th scope="col" className="px-4 py-2 w-10" />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <Fragment key={row.id}>
                    <tr className="border-t border-gray-100">
                      <td className="px-4 py-2">
                        <Link href={detachmentHref(row.id)} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}>
                          {row.name}
                        </Link>
                        {row.temporaryPosts > 0 && <div className="text-xs text-gray-400">+{row.temporaryPosts} temporary</div>}
                      </td>
                      <td className="px-4 py-2 text-gray-600">{row.client ?? '—'}</td>
                      <td className="px-4 py-2">
                        <div className="flex flex-col gap-0.5">
                          <ShiftDelta label="DS" text={row.cmp.summary.DS} />
                          <ShiftDelta label="NS" text={row.cmp.summary.NS} />
                        </div>
                      </td>
                      <td className="px-4 py-2"><ProposalBadge status={row.openProposal} /></td>
                      <td className="px-4 py-2"><ActionCell row={row} /></td>
                      <td className="px-4 py-2">
                        <button
                          type="button"
                          aria-expanded={expanded.has(row.id)}
                          aria-controls={`posts-vs-idof-grid-desktop-${row.id}`}
                          onClick={() => toggle(row.id)}
                          className={cn(TAP_MD, 'inline-flex items-center text-gray-500 hover:text-gray-700')}
                        >
                          {expanded.has(row.id) ? '▲' : '▼'}
                          <span className="sr-only">{expanded.has(row.id) ? 'Hide detail' : 'Show detail'} for {row.name}</span>
                        </button>
                      </td>
                    </tr>
                    {expanded.has(row.id) && (
                      <tr className="border-t border-gray-100 bg-gray-50">
                        <td colSpan={6} className="px-4" id={`posts-vs-idof-grid-desktop-${row.id}`}>
                          <ExpandGrid row={row} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Pagination */}
      {total > 0 && totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-gray-500 mt-3">
          <span>{total.toLocaleString()} site{total === 1 ? '' : 's'}</span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => goToPage(page - 1)}
              className={cn(TAP_MD, `inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded ${page <= 1 ? 'opacity-40 pointer-events-none' : 'hover:underline'}`)}
            >
              ‹ Prev
            </button>
            <span className="tabular-nums">Page {page} of {totalPages}</span>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => goToPage(page + 1)}
              className={cn(TAP_MD, `inline-flex items-center focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded ${page >= totalPages ? 'opacity-40 pointer-events-none' : 'hover:underline'}`)}
            >
              Next ›
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
