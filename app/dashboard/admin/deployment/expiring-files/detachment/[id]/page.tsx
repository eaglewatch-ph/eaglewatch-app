// app/dashboard/admin/deployment/expiring-files/detachment/[id]/page.tsx
//
// Dedicated per-detachment 201 File page (PR3 Task 10) — the "Full 201
// picture →" destination from the Overview tab's ranked-by-detachment table
// and inline drill-down. Shows the FULL chase grid for one detachment (not
// just the expired slice the Overview inline drill-down shows) plus the
// letterhead chase-sheet PDF.

import Link from 'next/link'
import { notFound } from 'next/navigation'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getDoc201LastImport, getDoc201TypeMap } from '@/lib/doc201/read'
import { loadDetachmentDocRows, loadExpiredHistory, getTypeIdByKey } from '../../overview/queries'
import ChaseGrid from '@/components/doc201/ChaseGrid'
import ExpiredHistorySection from '../../overview/ExpiredHistorySection'
import { parseDoc201FilterView } from '@/lib/doc201/doc-filter-views'
import { isExplicitExpiredHistoryYear, parseExpiredHistoryYear } from '@/lib/doc201/expired-history'
import { lastImportDataAsOfLabel } from '@/lib/doc201/freshness-labels'
import { loadDetachmentTarget } from '@/lib/doc201/detachment-targets-server'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

const EXPIRING_FILES_PATH = '/dashboard/admin/deployment/expiring-files'

export const dynamic = 'force-dynamic'
export const metadata = { title: '201 Files — Detachment' }

export default async function Page({
  params, searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ hist?: string; hy?: string }>
}) {
  await requireAdminSection('deployment') // view gate (redirects if denied) — layout also gates; matches ddo/page.tsx pattern
  const { id } = await params
  // `?types=` (the document selection) is deliberately NOT read here: ChaseGrid owns it client-side and writes it shallow, so a server
  // read would go stale the moment the selection changes. ChaseGrid parses it from the URL on the first render instead.
  const { hist, hy } = await searchParams
  const supabase = await createClient()

  const { data: det } = await (supabase as any)
    .from('detachments')
    .select('id, name, status')
    .eq('id', id)
    .maybeSingle()
  if (!det) notFound()

  const today = getRequestTodayPHT()
  // The type map is fetched once and shared with both callers that need it
  // (the doc-row loader re-fetches only when called standalone), matching
  // OverviewTab. `typeIdByKey` exists solely to let the history table's
  // doc-type labels deep-link back into All records.
  const typeMap = await getDoc201TypeMap(supabase)
  const [{ rows, unavailable }, lastImport, history, typeIdByKey, scopedTarget] = await Promise.all([
    loadDetachmentDocRows(id, today, typeMap),
    getDoc201LastImport(supabase),
    loadExpiredHistory(today, id),
    getTypeIdByKey(typeMap),
    // This SITE's own target (§3e item 2). PR 2 deliberately hid the Target row
    // and the goal line on a scoped table because the only target that existed
    // was company-wide and measured a different population. With a per-site
    // target they light up — which is the whole reason to want them.
    loadDetachmentTarget(id),
  ])

  return (
    <div className="mx-auto max-w-5xl p-4 sm:p-6 space-y-6">
      <BreadcrumbName value={id} label={det.name} />
      <div>
        <Link
          href="/dashboard/admin/deployment/expiring-files"
          className={cn(TAP_MD, 'inline-flex items-center md:inline text-sm text-blue-600 hover:underline')}
        >
          ← 201 Files Audit overview
        </Link>
      </div>

      {/* ONE grid over every chase guard, with the walk-in / clinic / licence split
          as preset chips and a per-document multi-select beside them. The header
          (title + counts + last import) is handed to the grid because its counts
          must follow the document selection, which only the client holds: the URL
          is written shallow, so a count computed here would go stale. The
          Download-PDF / Download-Excel buttons live INSIDE the grid so they
          always carry the selection's own `?types=`: a screen and a printout that
          disagree about who is on the list is the failure mode worth designing
          out. */}
      {unavailable ? (
        // A failed read is "unavailable", never an empty chase list.
        <div className="space-y-2">
          <h1 className="text-2xl font-bold text-gray-900">201 Files — {det.name ?? '(unnamed detachment)'}</h1>
          <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-3 text-sm text-red-800">
            Couldn&apos;t load this detachment&apos;s 201 files — try again.
          </p>
        </div>
      ) : (
        <ChaseGrid
          rows={rows}
          isAdmin
          heading={<h1 className="text-2xl font-bold text-gray-900">201 Files — {det.name ?? '(unnamed detachment)'}</h1>}
          dataAsOfLabel={lastImportDataAsOfLabel(lastImport)}
          pdfHref={`${EXPIRING_FILES_PATH}/detachment/${id}/pdf`}
          xlsxHref={`${EXPIRING_FILES_PATH}/detachment/${id}/xlsx`}
          bringOriginalsHref={`${EXPIRING_FILES_PATH}/bring-originals/pdf?det=${id}`}
          syncUrl
        />
      )}

      {/* Under the grids, not above them: the grids answer "who do I chase
          today", this answers "is chasing working here". The Target row and
          goal line render only when THIS SITE has its own target — the
          company-wide figure is never held against one site's population.
          No company-wide comparison row either: this page is about one site,
          and the Overview carries the org picture. */}
      <section className="space-y-2">
        <ExpiredHistorySection
          data={history}
          today={today}
          typeIdByKey={typeIdByKey}
          view={parseDoc201FilterView(hist)}
          initialYear={history ? parseExpiredHistoryYear(hy, history, today) : undefined}
          initialYearExplicit={isExplicitExpiredHistoryYear(hy, history)}
          scope={{ detachmentId: id, detachmentName: det.name ?? '(unnamed detachment)' }}
          scopedTarget={scopedTarget}
          recordsHref={`${EXPIRING_FILES_PATH}?detachment=${encodeURIComponent(id)}`}
        />
      </section>
    </div>
  )
}
