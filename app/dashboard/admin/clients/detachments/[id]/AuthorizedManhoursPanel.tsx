import { Fragment } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { PhtDate } from '@/components/datetime/PhtDate'
import { resolvePools } from '@/lib/detachments/pools'
import { loadMainOfficeId, loadOverdueGuardIds, OVERDUE_RELEVANT_STATUSES } from '@/lib/staffing/on-duty-loaders'
import type { StaffRow } from '@/lib/staffing/on-duty'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { buildPanelMatrix, panelMemberIds } from './panel-matrix'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import { requiredManhoursRows, type DayKey } from './required-manhours-rows'
import IdofLedgerTable from './IdofLedgerTable'
import CollapsibleSection from './CollapsibleSection'
import { splitIdofLines } from './manhours-collapse'
import ManpowerMatrix from '@/app/dashboard/supervisors-portal/roster/ManpowerMatrix'
import type { IdofEntry, PayrollPeriod } from '@/types/master-lists'
import ManhoursPeriodFilter from './ManhoursPeriodFilter'
import { loadPendingAugmentationGhostRows } from '@/lib/augmentation/pending-rows'
import { IDOF_INFORMED_BY_EMBED } from '@/lib/idof/informed-by'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const DAY_LABELS: Record<DayKey, string> = {
  sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat',
}
const DAY_FULL: Record<DayKey, string> = {
  sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday',
  thu: 'Thursday', fri: 'Friday', sat: 'Saturday',
}

interface Props {
  detachmentId: string
  batchId: string | null
  selectedPeriodId?: string
  /** Server-computed canEditSection(access, 'clients'); gates the ledger's one-click accounting buttons. */
  canEditAccounting?: boolean
}

export default async function AuthorizedManhoursPanel({
  detachmentId, batchId, selectedPeriodId, canEditAccounting = false,
}: Props) {
  const supabase = await createClient()
  // "Today" is the render's one PHT instant (getRequestTodayPHT), the same for this panel, the ManpowerMatrix it
  // renders and the page above it.
  const todayForMatrix = getRequestTodayPHT()
  const [
    { data: entries },
    { data: periods },
    { data: detachment },
    resolved,
    mainOfficeId,
    pendingGhostRows,
  ] = await Promise.all([
    // Typed select can't see the accounting_informed_by FK until the generated types catch up.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('idof_entries').select(`*, ${IDOF_INFORMED_BY_EMBED}`).eq('detachment_id', detachmentId).order('request_date', { ascending: false }),
    batchId
      ? supabase.from('payroll_periods').select('*').eq('batch_id', batchId).order('start_date', { ascending: true })
      : Promise.resolve({ data: [] as PayrollPeriod[] }),
    supabase.from('detachments').select('name').eq('id', detachmentId).single<{ name: string }>(),
    // The pool this page belongs to (a main + its live subs, or the detachment alone) — feeds the matrix only.
    resolvePools(supabase, [detachmentId], todayForMatrix),
    loadMainOfficeId(supabase),
    // Pending (not-yet-approved) augmentation reports for this detachment —
    // informational "ghost" rows only. A pending report has NO idof_entries
    // row yet (materializes on approval), so this is a SEPARATE query and
    // MUST NEVER feed into any of the headcount math above/below.
    loadPendingAugmentationGhostRows(supabase, { detachmentId, limit: 20 }),
  ])
  const idofs = (entries ?? []) as IdofEntry[]
  const detachmentName = detachment?.name ?? ''
  const periodList = (periods ?? []) as PayrollPeriod[]
  const todayIso = todayForMatrix  // PHT-aligned
  const selected = periodList.find((p) => p.id === selectedPeriodId)
    ?? periodList.find((p) => p.start_date <= todayIso && todayIso <= p.end_date)
    ?? periodList.find((p) => p.status === 'open' && p.start_date >= todayIso)
    ?? periodList[periodList.length - 1]

  // One row per PHT calendar day of the period (see required-manhours-rows.ts).
  const dayRows = selected ? requiredManhoursRows(idofs, selected.start_date, selected.end_date) : []
  const totalDayHours = dayRows.reduce((s, r) => s + r.dayGuards * r.hoursDay, 0)
  const totalNightHours = dayRows.reduce((s, r) => s + r.nightGuards * r.hoursNight, 0)
  const totalDayGuards = dayRows.reduce((s, r) => s + r.dayGuards, 0)
  const totalNightGuards = dayRows.reduce((s, r) => s + r.nightGuards, 0)

  const fmt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  // Presentation only: the ledger splits into current vs ended lines; every total above still reads ALL `idofs`.
  const { current, ended, latestEndedOn } = splitIdofLines(idofs, todayForMatrix)

  // ─── Manpower Roster Computation on the POOL (spec §4/§6.2) ──────────────────
  // A main pools its live subs (permanent lines + on-duty staff, before rounding, at the main's ratio); a sub shows
  // its own posts and a link to its main, with no verdict. buildPanelMatrix is the roster's builder, so the numbers
  // are the same ones the roster and the snapshot use. Only the matrix reads other members' rows.
  const memberIds = panelMemberIds(detachmentId, resolved)
  const otherIds = memberIds.filter((m) => m !== detachmentId)
  const [otherIdofs, staff, permanentCovered] = await Promise.all([
    otherIds.length === 0
      ? Promise.resolve([] as IdofEntry[])
      : selectAllInChunks<IdofEntry>(otherIds, (chunk) =>
          supabase.from('idof_entries').select('*').in('detachment_id', chunk)
            .lte('start_date', todayForMatrix).or(`end_date.is.null,end_date.gte.${todayForMatrix}`)),
    // lint:employee-columns — the column list must stay a string literal at the read site.
    selectAllInChunks<StaffRow>(memberIds, (chunk) =>
      supabase.from('employees').select('id, detachment_id, status, employee_type')
        .in('detachment_id', chunk).not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)),
    // (b) the other members' IDOF read above is date-filtered, so "is the store covered" is the date-free permanent read.
    loadPermanentCoverage(supabase, memberIds),
  ])
  const overdueIds = await loadOverdueGuardIds(
    supabase, staff.filter((s) => OVERDUE_RELEVANT_STATUSES.has(s.status)).map((s) => s.id))
  const { matrix, mainLink } = buildPanelMatrix({
    detachmentId, resolved, idofRows: [...idofs, ...otherIdofs], permanentCovered, staff, overdueIds, mainOfficeId, today: todayForMatrix,
  })
  const inPool = matrix.poolLabel !== null || mainLink !== null

  return (
    <div className="space-y-4">
      {/* Top row: 2-column panels */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* LEFT: Required Manhours per Day */}
        <CollapsibleSection
          title="Required Manhours per Day according to IDOF"
          summary={selected ? `${selected.period_code} · ${fmt(totalDayHours + totalNightHours)} h` : 'No period selected'}
          defaultOpen={selectedPeriodId !== undefined}
        >
          <p className="px-4 py-1.5 text-xs text-gray-500 border-b border-gray-100">
            As of <PhtDate ymd={todayForMatrix} />
          </p>
          {inPool && (
            <p className="px-4 py-1.5 text-[11px] text-gray-500 border-b border-gray-100">
              Billing and authorized man-hours stay per detachment.
            </p>
          )}
          <ManhoursPeriodFilter periods={periodList} selectedId={selected?.id ?? ''} />
          <div className="overflow-x-auto max-h-[400px]">
            <table className="w-full text-sm text-gray-900">
              <thead className="bg-gray-50 sticky top-0">
                <tr className="text-gray-600">
                  <th className="px-2 py-2 text-left">Day</th>
                  <th className="px-2 py-2 text-left">Date</th>
                  <th className="px-2 py-2 text-left">Shift</th>
                  <th className="px-2 py-2 text-right">Guards</th>
                  <th className="px-2 py-2 text-right">Hours</th>
                  <th className="px-2 py-2 text-right">Total Hours</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {dayRows.map((r, i) => (
                  <Fragment key={i}>
                    <tr className="hover:bg-gray-50">
                      <td rowSpan={2} className="px-2 py-1 align-top font-medium">{DAY_LABELS[r.dow]}</td>
                      <td rowSpan={2} className="px-2 py-1 align-top text-gray-600">
                        {formatShortDatePHT(r.date, { year: true })}
                      </td>
                      <td className="px-2 py-1">Day</td>
                      <td className="px-2 py-1 text-right">{r.dayGuards}</td>
                      <td className="px-2 py-1 text-right">{fmt(r.hoursDay)}</td>
                      <td className="px-2 py-1 text-right">{fmt(r.dayGuards * r.hoursDay)}</td>
                    </tr>
                    <tr className="hover:bg-gray-50">
                      <td className="px-2 py-1">Night</td>
                      <td className="px-2 py-1 text-right">{r.nightGuards}</td>
                      <td className="px-2 py-1 text-right">{fmt(r.hoursNight)}</td>
                      <td className="px-2 py-1 text-right">{fmt(r.nightGuards * r.hoursNight)}</td>
                    </tr>
                  </Fragment>
                ))}
                {dayRows.length === 0 && (
                  <tr><td colSpan={6} className="px-2 py-6 text-center text-gray-400">
                    {!batchId
                      ? 'Assign a batch to this detachment to manage payroll periods.'
                      : periodList.length === 0
                        ? 'No payroll periods for this batch. Create one in Headquarters → Clients → Payroll Periods.'
                        : 'No period selected.'}
                  </td></tr>
                )}
              </tbody>
              {dayRows.length > 0 && (
                <tfoot className="bg-gray-50 font-semibold">
                  <tr>
                    <td colSpan={2} rowSpan={2} className="px-2 py-1 text-right">TOTAL</td>
                    <td className="px-2 py-1">Day</td>
                    <td className="px-2 py-1 text-right">{totalDayGuards}</td>
                    <td className="px-2 py-1"></td>
                    <td className="px-2 py-1 text-right">{fmt(totalDayHours)}</td>
                  </tr>
                  <tr>
                    <td className="px-2 py-1">Night</td>
                    <td className="px-2 py-1 text-right">{totalNightGuards}</td>
                    <td className="px-2 py-1"></td>
                    <td className="px-2 py-1 text-right">{fmt(totalNightHours)}</td>
                  </tr>
                  <tr>
                    <td colSpan={5} className="px-2 py-1 text-right">Grand Total</td>
                    <td className="px-2 py-1 text-right">{fmt(totalDayHours + totalNightHours)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </CollapsibleSection>

        {/* RIGHT: Manpower Roster Computation Table — same component the
            supervisor portal uses, scoped to this single detachment. */}
        <div className="space-y-2">
          {mainLink && (
            <Link
              href={`/dashboard/admin/clients/detachments/${mainLink.id}`}
              className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-blue-600 hover:underline')}
            >
              Open {mainLink.name}&apos;s detachment page →
            </Link>
          )}
          <ManpowerMatrix
            matrix={matrix}
            detachmentId={detachmentId}
            reportDate={todayForMatrix}
            incomingApplies
          />
        </div>
      </div>

      {/* Authorized Manhours list */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-gray-700">Authorized Manhours</h3>
            <span className="text-xs text-gray-500">{current.length} current · {ended.length} ended</span>
            {pendingGhostRows.length > 0 && (
              <span
                title="Awaiting approval — not yet counted in any total"
                className="inline-flex items-center rounded-full bg-indigo-100 text-indigo-700 px-2 py-0.5 text-[11px] font-medium"
              >
                {pendingGhostRows.length} pending approval{pendingGhostRows.length === 1 ? '' : 's'}
              </span>
            )}
          </div>
          <Link href={`/dashboard/admin/clients/detachments/${detachmentId}/idofs/new`}
            className={cn(TAP_MD, 'inline-flex items-center px-3 py-1 bg-blue-600 text-white text-sm font-medium rounded hover:bg-blue-700')}>
            + Add
          </Link>
        </div>
        <IdofLedgerTable
          rows={current}
          ghostRows={pendingGhostRows}
          detachmentId={detachmentId}
          detachmentName={detachmentName}
          canEdit={canEditAccounting}
          emptyText={idofs.length === 0 ? 'No authorized manhour entries yet.' : 'No current authorized manhour entries.'}
        />
        {ended.length > 0 && (
          <div className="border-t border-gray-200 p-3">
            <CollapsibleSection
              title={`Ended lines (${ended.length})`}
              summary={latestEndedOn ? `latest ended ${latestEndedOn}` : undefined}
            >
              <IdofLedgerTable rows={ended} detachmentId={detachmentId} detachmentName={detachmentName} emptyText="" canEdit={canEditAccounting} />
            </CollapsibleSection>
          </div>
        )}
      </div>
    </div>
  )
}
