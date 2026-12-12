import { notFound, redirect } from 'next/navigation'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { hasAdminClient } from '@/lib/supabase/admin'
import { isTrashTabKey, type TrashTabKey } from '@/lib/reports/trash/config'
import { clampPage, totalPages } from '@/lib/reports/trash/search'
import { loadTrashCounts, loadTrashPage } from '@/lib/reports/trash/loader'
import TrashClient from './TrashClient'

export const metadata = { title: 'Trash' }


export const dynamic = 'force-dynamic'

export default async function ReportsTrashPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; page?: string; q?: string; from?: string; to?: string }>
}) {
  const access = await getAdminAccess()
  if (!access?.isSuperAdmin) notFound()

  const params = await searchParams
  const kind: TrashTabKey = isTrashTabKey(params.tab) ? params.tab : 'uir'
  const page = clampPage(params.page)
  const q = params.q?.trim() ?? ''
  const from = params.from ?? ''
  const to = params.to ?? ''

  if (!hasAdminClient()) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6')}>
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Service role not configured — Trash is unavailable.
        </div>
      </div>
    )
  }

  const [counts, pageResult] = await Promise.all([
    loadTrashCounts(),
    loadTrashPage({ kind, page, q, from, to }),
  ])

  // Clamp an over-range page (after a bulk action empties the last page, or a
  // stale deep link) back to the last valid page - keeps the footer honest and
  // avoids a false "empty" state. Server redirect so URL <-> displayed page stay
  // in sync for every entry path.
  const maxPage = totalPages(pageResult.total)
  if (pageResult.total > 0 && page > maxPage) {
    const sp = new URLSearchParams()
    sp.set('tab', kind)
    if (q) sp.set('q', q)
    if (from) sp.set('from', from)
    if (to) sp.set('to', to)
    if (maxPage > 1) sp.set('page', String(maxPage))
    redirect(`/dashboard/admin/reports-trash?${sp.toString()}`)
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <TrashClient
        kind={kind}
        counts={counts}
        rows={pageResult.rows}
        total={pageResult.total}
        page={page}
        q={q}
        from={from}
        to={to}
        deleterNames={pageResult.deleterNames}
      />
    </div>
  )
}
