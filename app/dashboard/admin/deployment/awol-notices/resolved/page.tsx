import { cn } from '@/lib/utils'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import ResolvedNoticesClient, { type ResolvedRow } from './ResolvedNoticesClient'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { getLatestRbtdsForGuards } from '@/lib/movements/links'
import { getAwolTabHintForGuard, type AwolTabHint } from '@/lib/awol/links'
import { getIasLinksForCases } from '@/lib/awol/discipline-link'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

const SIDE_CHECK_ORDER = ['back-to-duty requests', 'discipline cases']

function ResolvedHeading() {
  return (
    <PageHeading
      className="mb-4"
      title="AWOL notices — Resolved"
      caption="Closed AWOL cases. You can still record what happened to their letters."
    />
  )
}

export const metadata = { title: 'AWOL Notices — Resolved' }

const PAGE_SIZE_OPTIONS = [25, 50, 100]
const DEFAULT_PAGE_SIZE = 50
const INDEX_PAGE_SIZE = 1000 // the API's max_rows
const PAGE_OUT_OF_RANGE = 'PGRST103' // an exact-count read whose offset is past the last row
const HEAVY_COLS =
  'id, employee_id, closed_at, outcome, confirmed_at, last_duty_date, current_notice_sequence, closing_movement_id, employees(full_name, guard_code), detachments!detachment_id(name), guard_movement_reports!closing_movement_id(movement_type, effective_date), awol_notices(id, sequence, date_sent, delivery_status, returned_at, returned_reason, returned_resolution, proof_path, pdf_path)'

export default async function ResolvedNoticesPage({
  searchParams,
}: {
  searchParams: Promise<{ employeeId?: string; q?: string; outcome?: string; page?: string; pageSize?: string }>
}) {
  const params = await searchParams
  // Row actions gate on requireAdminSectionEdit('deployment'); the controls follow it.
  // awol-notices/layout.tsx guarantees an admin, so the bare form is the right narrowing.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const employeeId = params.employeeId
  const q = (params.q ?? '').trim().toLowerCase()
  const outcome = (params.outcome ?? '').trim().toLowerCase()
  const requestedPage = Math.max(1, parseInt(params.page ?? '1', 10) || 1)
  const pageSize = (() => {
    const n = parseInt(params.pageSize ?? String(DEFAULT_PAGE_SIZE), 10)
    return PAGE_SIZE_OPTIONS.includes(n) ? n : DEFAULT_PAGE_SIZE
  })()

  const sb: any = await createClient()
  // The closed cases the employee and outcome filters keep: ONE definition for both paths below, so their totals cannot drift apart.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const closedCases = (cols: string, opts?: { count: 'exact' }): any => {
    let query = sb.from('awol_cases').select(cols, opts).not('closed_at', 'is', null)
    if (employeeId) query = query.eq('employee_id', employeeId)
    if (outcome) query = query.eq('outcome', outcome)
    return query
  }
  // Without a search the database filters, counts and pages: only the visible range is read. With a search (a name / code / detachment substring match
  // that runs in memory) paging runs over a LIGHT index of every closed case (just what the search matches on), so the whole history is searchable and the
  // last page is reachable; only the visible page (≤100 ids) then reads the heavy select. Same shape as expiring-files loadRenewedPage.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let cases: any // rows are shaped below (the Supabase boundary is untyped here, as before)
  let total: number
  let page: number
  try {
    if (!q) {
      // The same total order as the index (closed_at desc, id desc: id is unique, so a page never repeats or skips a row), one visible range per read.
      const readRange = (pg: number) =>
        closedCases(HEAVY_COLS, { count: 'exact' })
          .order('closed_at', { ascending: false }).order('id', { ascending: false })
          .range((pg - 1) * pageSize, pg * pageSize - 1)
      let res = await readRange(requestedPage)
      page = requestedPage
      if (res.error?.code === PAGE_OUT_OF_RANGE) {
        // An offset past the last row answers 416 with no count: take the total from the first row, then read the last page (the index path clamps the same way).
        const first = await closedCases('id', { count: 'exact' }).order('closed_at', { ascending: false }).order('id', { ascending: false }).range(0, 0)
        if (first.error || first.status === 0 || typeof first.count !== 'number') throw first.error ?? new Error('awol resolved count read never reached the server')
        page = Math.max(1, Math.ceil(first.count / pageSize))
        res = await readRange(page)
      } else if (!res.error && res.status !== 0 && Array.isArray(res.data) && res.data.length === 0 && typeof res.count === 'number' && res.count > 0 && page > 1) {
        // An offset exactly equal to the count is NOT a 416: it answers 200 with no rows and the count. Clamp to the last page the count allows, as above.
        page = Math.max(1, Math.ceil(res.count / pageSize))
        res = await readRange(page)
      }
      if (res.error) throw res.error
      // supabase-js resolves a network failure as { data: null, error: null, status: 0 }: a failed read, not an empty page.
      if (res.status === 0 || !Array.isArray(res.data) || typeof res.count !== 'number') throw new Error('awol resolved page read never reached the server')
      cases = res.data
      total = res.count
    } else {
      // Every closed case, newest first, read by KEYSET on the total order (closed_at desc, id desc): an OFFSET page would shift by one for every case that
      // closes mid-read and return a row twice (so the total and the pages would be off). Each read asks only for rows strictly after the last row read,
      // with the cursor's own raw closed_at (quoted so a "+" offset survives) and id. Same shape as the Resolved CSV export route.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const index: any[] = []
      let after: { closedAt: string; id: string } | null = null
      for (;;) {
        let query = closedCases('id, closed_at, employees(full_name, guard_code), detachments!detachment_id(name)')
        if (after) query = query.or(`closed_at.lt."${after.closedAt}",and(closed_at.eq."${after.closedAt}",id.lt."${after.id}")`)
        const { data, error, status } = await query.order('closed_at', { ascending: false }).order('id', { ascending: false }).limit(INDEX_PAGE_SIZE)
        if (error) throw error
        // supabase-js resolves a network failure as { data: null, error: null, status: 0 }: a failed read, not an empty page.
        if (status === 0 || !Array.isArray(data)) throw new Error('awol resolved index read never reached the server')
        index.push(...data)
        if (data.length < INDEX_PAGE_SIZE) break // exhausted the result set
        const last: { closed_at: string; id: string } = data[data.length - 1]
        after = { closedAt: last.closed_at, id: last.id }
      }
      // q filters in-memory over the full index: same name/code/detachment substring semantics as the CSV export route.
      const filtered = index.filter(
        (c) =>
          (c.employees?.full_name ?? '—').toLowerCase().includes(q) ||
          (c.employees?.guard_code ?? '').toLowerCase().includes(q) ||
          (c.detachments?.name ?? '—').toLowerCase().includes(q),
      )
      total = filtered.length
      const totalPages = Math.max(1, Math.ceil(total / pageSize))
      page = Math.min(requestedPage, totalPages)
      const from = (page - 1) * pageSize
      const pageIds: string[] = filtered.slice(from, from + pageSize).map((c) => c.id)
      cases = []
      if (pageIds.length > 0) {
        // The visible page's ids go in chunks (a 100-row page would put 100 UUIDs in one URL); any chunk error throws rather than dropping ids.
        const data = await selectAllInChunks<{ id: string }>(pageIds, (chunk) =>
          sb
            .from('awol_cases')
            .select(HEAVY_COLS)
            .in('id', chunk),
        )
        // The page read answers in no particular order: restore the index's newest-first order.
        const byId = new Map<string, unknown>(data.map((c) => [c.id, c]))
        cases = pageIds.flatMap((id) => (byId.has(id) ? [byId.get(id)] : []))
      }
    }
  } catch (e) {
    // A failed case read (any page, or a reply that never reached the server) is a failure, never "No resolved AWOL cases" / "0 closed cases": say so (with Retry) in place of the list.
    console.error('[awol/resolved] cases', { error: e })
    return (
      <div className={cn(WIDE_PAGE, 'p-4 md:p-6')}>
        <ResolvedHeading />
        <div className="mt-4"><LoadFailedAlert what="the resolved AWOL cases" /></div>
      </div>
    )
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pageRows: ResolvedRow[] = cases.map((c: any) => {
    const cm = c.guard_movement_reports
    // Only SENT notices (those with a date_sent) are shown/actionable here —
    // an un-generated slot has nothing to record a delivery outcome against.
    // Plain data only (string keys, no functions): this crosses the
    // Server→Client boundary into ResolvedNoticesClient.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const noticeItems = ((c.awol_notices ?? []) as any[])
      .filter((n) => n.date_sent)
      .sort((a, b) => a.sequence - b.sequence)
      .map((n) => ({
        id: n.id as string,
        sequence: n.sequence as number,
        dateSent: n.date_sent as string | null,
        deliveryStatus: n.delivery_status as string | null,
        returnedReason: n.returned_reason as string | null,
        returnedResolution: n.returned_resolution as string | null,
        proofPath: n.proof_path as string | null,
        pdfPath: n.pdf_path as string | null,
      }))
    return {
      id: c.id,
      employeeId: c.employee_id as string,
      name: c.employees?.full_name ?? '—',
      guardCode: c.employees?.guard_code ?? '',
      detachment: c.detachments?.name ?? '—',
      outcome: c.outcome ?? null,
      confirmedAt: c.confirmed_at ? formatPhtDateTime(c.confirmed_at, 'medium') : null,
      lastDuty: c.last_duty_date ?? null,
      closedAt: c.closed_at ? formatPhtDateTime(c.closed_at, 'medium') : null,
      closingMovementLabel: cm ? (MOVEMENT_LABEL[cm.movement_type as keyof typeof MOVEMENT_LABEL] ?? cm.movement_type) : null,
      closingMovementDate: cm?.effective_date ?? null,
      rbtd: null,
      noticeItems,
    }
  })

  // The latest-RBTD lookup and the discipline-case link lookup only fan out for the visible page, not the whole closed-case history —
  // independent of each other, so run them concurrently. Both only flag rows: if one fails the list still shows, with one warning naming it
  // (and "File discipline case…" is not offered, since the case may already have one).
  const sideChecksFailed: string[] = []
  const sideCheck = <T,>(what: string, run: Promise<T>, fallback: T): Promise<T> =>
    run.catch((e) => {
      console.error('[awol/resolved] side check failed', { check: what, error: e })
      sideChecksFailed.push(what)
      return fallback
    })
  const [rbtdMap, iasLinks] = await Promise.all([
    sideCheck('back-to-duty requests', getLatestRbtdsForGuards(sb, pageRows.map((r) => r.employeeId)), new Map<string, { id: string; reviewStatus: string }>()),
    sideCheck('discipline cases', getIasLinksForCases(sb, pageRows.map((r) => r.id)), new Map<string, { id: string; blotterCaseNo: string }>()),
  ])
  const rowsWithRbtd = pageRows.map((r) => ({
    ...r,
    rbtd: rbtdMap.get(r.employeeId) ?? null,
    linkedIas: iasLinks.get(r.id) ?? null,
  }))

  // Stale deep-link rescue: a movement linked here, but the guard's case isn't
  // closed (it reopened or was never closed). Point at the tab where it lives.
  let tabHint: AwolTabHint | null = null
  if (employeeId && total === 0) {
    const hint = await getAwolTabHintForGuard(sb, employeeId)
    if (hint && hint.tab !== 'resolved') tabHint = hint
  }

  return (
    <div className={cn(WIDE_PAGE, 'p-4 md:p-6')}>
      <ResolvedHeading />
      <ResolvedNoticesClient
        rows={rowsWithRbtd}
        total={total}
        page={page}
        pageSize={pageSize}
        pageSizeOptions={PAGE_SIZE_OPTIONS}
        initialQ={params.q ?? ''}
        initialOutcome={outcome}
        exportPath="/dashboard/admin/deployment/awol-notices/resolved/export"
        focusEmployeeId={employeeId ?? null}
        tabHint={tabHint}
        canEdit={canEdit}
        sideChecksFailed={sideChecksFailed.sort((a, b) => SIDE_CHECK_ORDER.indexOf(a) - SIDE_CHECK_ORDER.indexOf(b))}
      />
    </div>
  )
}
