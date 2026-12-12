// app/dashboard/admin/audit-log/dtr-confirmations/pending/page.tsx
//
// "DTR confirmations pending" drill — the LIVE backlog behind the dashboard
// card (its sibling route lists past confirm/unconfirm EVENTS; this page
// lists the sites still waiting). One row per detachment with unconfirmed
// dtr_entries in the 30-day window, split into "no accountable party" (the
// data chore) and "has accountable party".
//
// Gate: requireAdmin() only — deliberately the same gate as the card, so
// nobody who can see the card bounces here (/audit-log/* carries no
// classification; the operationally-adjacent /manhour/ home was rejected for
// exactly that reason — see the 2026-08-13 design spec).
//
// All ~179 sites arrive pre-counted from one RPC; filter/sort/pagination are
// in-memory over URL params. No per-interaction refetch.
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { Suspense } from 'react'
import { requireAdmin } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { loadDtrPendingSites } from '@/lib/dashboard/dtr-pending-sites'
import {
  filterPendingSites,
  sortPendingSites,
  type PendingSite,
  type PendingSort,
} from '@/lib/dashboard/dtr-confirmations-pending-pure'
import { parseSort } from '@/lib/queue-page/sort'
import { diffDaysPHT, formatDatePHT } from '@/lib/datetime/pht'
import type { SectionPayload } from '@/components/admin/queue-page/types'
import { PENDING_TAXONOMY, SORT_KEYS, type PendingDrillRow } from './pending-config'
import PendingDrillClient from './PendingDrillClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'DTR Confirmations — Pending Sites' }

const DEFAULT_PER_PAGE = 25

function clampPage(raw: string | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}
function clampPerPage(raw: string | undefined): number {
  const n = parseInt(raw ?? '', 10)
  return [10, 25, 50, 100].includes(n) ? n : DEFAULT_PER_PAGE
}

export default async function DtrPendingDrillPage({
  searchParams,
}: {
  searchParams?: Promise<{
    q?: string
    client?: string
    area?: string
    sort?: string
    per_page?: string
    unassigned_page?: string
    assigned_page?: string
  }>
}) {
  try {
    await requireAdmin()
  } catch (e) {
    if (e instanceof Error && (e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    notFound()
  }
  const sp = (await searchParams) ?? {}
  const q = (sp.q ?? '').trim()
  const client = sp.client ?? ''
  const area = sp.area ?? ''
  const rawSort = parseSort(sp.sort)
  const sort: PendingSort | null =
    rawSort && (SORT_KEYS as readonly string[]).includes(rawSort.key)
      ? (rawSort as PendingSort)
      : null
  const perPage = clampPerPage(sp.per_page)
  const pages = { unassigned: clampPage(sp.unassigned_page), assigned: clampPage(sp.assigned_page) }

  const { sites, windowStart, windowEnd } = await loadDtrPendingSites()

  // Option lists come from the UNFILTERED set so picking one filter doesn't
  // empty the other dropdown.
  const clientOptions = [...new Set(sites.map((s) => s.clientName).filter((v): v is string => !!v))]
    .sort((a, b) => a.localeCompare(b))
  const areaOptions = [...new Set(sites.map((s) => s.area).filter((v): v is string => !!v))]
    .sort((a, b) => a.localeCompare(b))

  const filtered = sortPendingSites(filterPendingSites(sites, { q, client, area }), sort)

  const today = getRequestTodayPHT()
  const toRow = (s: PendingSite): PendingDrillRow => ({
    id: s.detachmentId,
    name: s.name,
    clientName: s.clientName,
    area: s.area,
    accountable: s.accountable,
    accountablePosition: s.accountablePosition,
    pendingCells: s.pendingCells,
    oldestWorkDate: s.oldestWorkDate,
    daysPending: diffDaysPHT(s.oldestWorkDate, today),
    status: s.accountable ? 'assigned' : 'unassigned',
  })
  const byStatus = {
    unassigned: filtered.filter((s) => !s.accountable).map(toRow),
    assigned: filtered.filter((s) => s.accountable).map(toRow),
  }

  const hrefFor = (statusId: 'unassigned' | 'assigned', page: number): string => {
    const params = new URLSearchParams()
    if (q) params.set('q', q)
    if (client) params.set('client', client)
    if (area) params.set('area', area)
    if (sp.sort && sort) params.set('sort', sp.sort)
    if (perPage !== DEFAULT_PER_PAGE) params.set('per_page', String(perPage))
    for (const id of ['unassigned', 'assigned'] as const) {
      const p = id === statusId ? page : pages[id]
      if (p > 1) params.set(`${id}_page`, String(p))
    }
    const qs = params.toString()
    return qs ? `?${qs}` : '?'
  }

  const sections: SectionPayload<PendingDrillRow>[] = PENDING_TAXONOMY.map((taxonomy) => {
    const id = taxonomy.id as 'unassigned' | 'assigned'
    const rows = byStatus[id]
    const maxPage = Math.max(1, Math.ceil(rows.length / perPage))
    const page = Math.min(pages[id], maxPage)
    const start = (page - 1) * perPage
    return {
      taxonomy,
      rows: rows.slice(start, start + perPage),
      totalRows: rows.length,
      page,
      perPage,
      prevHref: page > 1 ? hrefFor(id, page - 1) : null,
      nextHref: page < maxPage ? hrefFor(id, page + 1) : null,
    }
  })

  // Metric tiles agree with the FILTERED table, not the unfiltered universe.
  const totalCells = filtered.reduce((a, s) => a + s.pendingCells, 0)
  const oldest = filtered.reduce<string | null>(
    (min, s) => (min === null || s.oldestWorkDate < min ? s.oldestWorkDate : min),
    null,
  )

  return (
    <div className={cn(WIDE_PAGE, 'py-4 sm:py-6 space-y-4')}>
      <nav className="text-sm text-gray-500">
        <Link href="/dashboard/admin/audit-log" className={cn(TAP_MD, 'inline-flex items-center md:inline hover:text-blue-600')}>Audit Log</Link>
        <span className="mx-2">&rsaquo;</span>
        <Link href="/dashboard/admin/audit-log/dtr-confirmations" className={cn(TAP_MD, 'inline-flex items-center md:inline hover:text-blue-600')}>DTR Confirmations</Link>
        <span className="mx-2">&rsaquo;</span>
        <span className="text-gray-700">Pending</span>
      </nav>
      {/* Pending ⇄ History toggle (sibling pages) — mirrors the history page's */}
      <div className="flex gap-1" role="tablist" aria-label="DTR confirmations views">
        <span role="tab" aria-selected="true" className={cn(TAP_MD, 'inline-flex items-center text-xs px-3 py-1.5 rounded-md bg-gray-900 text-white font-medium')}>
          Pending sites
        </span>
        <Link role="tab" aria-selected="false" href="/dashboard/admin/audit-log/dtr-confirmations"
          className={cn(TAP_MD, 'inline-flex items-center text-xs px-3 py-1.5 rounded-md border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 font-medium')}>
          History
        </Link>
      </div>
      <Suspense fallback={null}>
        <PendingDrillClient
          sections={sections}
          q={q}
          client={client}
          area={area}
          clientOptions={clientOptions}
          areaOptions={areaOptions}
          sortRaw={sp.sort ?? null}
          grandTotal={sites.length}
          metrics={{
            sites: filtered.length,
            cells: totalCells,
            unassigned: byStatus.unassigned.length,
            oldestLabel: oldest ? `${formatDatePHT(oldest)} · ${diffDaysPHT(oldest, today)}d` : '—',
          }}
          windowStart={windowStart}
          windowEnd={windowEnd}
        />
      </Suspense>
    </div>
  )
}
