// components/detachment/DetachmentHealthCard.tsx
import { createClient } from '@/lib/supabase/server'
import { computeConfirmRate } from '@/lib/detachment-health/confirm-rate'
import { computePresentOverAuthorized } from '@/lib/detachment-health/present-count'
import { getDetachmentSoundoffCompliance7d } from '@/lib/detachment-health/soundoff-compliance'
import { getDetachmentManhourDeltaPeriod } from '@/lib/detachment-health/period-delta'
import { getArrivalOverdueTodayForDetachment } from '@/lib/deployment-soundoff/read'
import { getArrivalComplianceCellForDetachment } from '@/lib/deployment-soundoff/compliance'
import { authorizedGdsForDateWithTemp, countLedgerForStore, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { DetachmentHealthPill } from './DetachmentHealthPill'
import { healthPillVariant } from '@/lib/detachment-health/pill-variant'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import GlanceCell from './GlanceCell'
import { buildHealthCells } from '@/lib/detachment-health/glance-cells'

export async function DetachmentHealthCard({ detachmentId }: { detachmentId: string }) {
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // Current period for this detachment (batch_id + range test). Needed before
  // the confirm-% queries, so resolve it first. (Cheap, indexed.)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: detRow } = await (supabase as any)
    .from('detachments').select('batch_id, ds_count, ns_count, status, start_date').eq('id', detachmentId).maybeSingle()
  const batchId = (detRow as { batch_id: string | null } | null)?.batch_id
  let period: { start_date: string; end_date: string } | null = null
  if (batchId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: p } = await (supabase as any)
      .from('payroll_periods')
      .select('start_date, end_date')
      .eq('batch_id', batchId)
      .lte('start_date', today)
      .gte('end_date', today)
      .maybeSingle()
    period = (p as { start_date: string; end_date: string } | null) ?? null
  }

  // Parallel queries (each helper / inline count is independent).
  const [
    soundoffPct,
    manhourDelta,
    openGRsCount,
    presentToday,
    confirmStats,
    idofsRes,
    dtrRows30d,
    arrivalOverdueToday,
    arrivalComplianceCell,
  ] = await Promise.all([
    getDetachmentSoundoffCompliance7d(detachmentId),
    getDetachmentManhourDeltaPeriod(detachmentId),
    // Open GRs — guard_requests.detachment_id is a direct FK. Count BOTH
    // 'pending' and 'flagged' to stay definitionally consistent with the
    // global open_guard_requests_count KPI (snapshot_kpis_for_today counts
    // status in ('pending','flagged')) — a flagged request is still open,
    // awaiting resubmission (see lib/guard-requests/status-transitions.ts).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_requests')
      .select('*', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .in('status', ['pending', 'flagged'])
      .then((r: { count: number | null }) => r.count ?? 0),
    // Present today — dtr_entries rows with status='present' on today's work_date
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('dtr_entries')
      .select('*', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .eq('work_date', today)
      .eq('status', 'present')
      .then((r: { count: number | null }) => r.count ?? 0),
    // DTR confirm % for current period
    period
      ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
        Promise.all([
          (supabase as any)
            .from('dtr_entries')
            .select('*', { count: 'exact', head: true })
            .eq('detachment_id', detachmentId)
            .gte('work_date', period.start_date)
            .lte('work_date', period.end_date),
          (supabase as any)
            .from('dtr_entries')
            .select('*', { count: 'exact', head: true })
            .eq('detachment_id', detachmentId)
            .gte('work_date', period.start_date)
            .lte('work_date', period.end_date)
            .not('confirmed_at', 'is', null),
        ]).then(([total, confirmed]: [{ count: number | null }, { count: number | null }]) => ({
          total: total.count ?? 0,
          confirmed: confirmed.count ?? 0,
        }))
      : Promise.resolve({ total: 0, confirmed: 0 }),
    // IDOF ledger for today's authorized headcount. Narrow select to ONLY the
    // columns authorizedGdsForDate reads (post_type, validity window,
    // request_type, + the 14 DOW count columns) — avoids pulling
    // photo_urls/remarks/etc. blobs we never use.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('idof_entries')
      .select('post_type, start_date, end_date, request_type, ' +
        'sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, ' +
        'sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count')
      .eq('detachment_id', detachmentId)
      .then((r: { data: unknown[] | null; error: unknown }) => ({ rows: r.data ?? [], failed: !!r.error })),
    // No-data probe: does this detachment have ANY DTR rows in the last 30 days?
    // If not, it doesn't do digital timekeeping → time-record KPIs show "No data"
    // instead of a misleading red 0%. Window anchored on PHT today (work_date is
    // a PHT calendar date) per CLAUDE.md §5, not the UTC wall-clock.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('dtr_entries').select('*', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .gte('work_date', new Date(new Date(today).getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10))
      .then((r: { count: number | null }) => r.count ?? 0),
    // Arrival overdue today — null unless the feature is on AND this detachment
    // is arrival-enabled (self-gated inside the helper). Kept out of the
    // time-record "No data" gating: it's an independent operational signal.
    // The reader throws on a failed read: hide the KPI (null), never show a 0 it could not count.
    getArrivalOverdueTodayForDetachment(detachmentId, today).catch(() => null),
    // Arrival compliance (missed-rate % + chronic guard count) over the rolling
    // window — null unless arrival is globally on AND the detachment is enrolled.
    // Runs in parallel with the overdue-today count (both hit the same detachment
    // enabled-flag check, but the second is cheaper via getArrivalComplianceForWindow).
    getArrivalComplianceCellForDetachment(detachmentId).catch(() => null),
  ])

  // Authorized today across both shifts — the EFFECTIVE count (permanent +
  // temporary, clamped jointly), because Present/Authorized is an operational
  // comparison: an approved augmentation raises what "fully staffed" means and
  // an approved temporary reduction lowers it (owner decision 2026-09-24).
  // Billed stays permanent-only; this KPI is not a billing figure.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const idofRows = idofsRes.rows as any[]
  // Count ledger: the saved-count stand-in for an active store no permanent IDOF covers (CLAUDE.md invariant #3).
  // (a) the IDOF read in the batch above has no date filter, so idofCoversStore(rows) is the whole-store answer.
  const store = detRow as { ds_count: number | null; ns_count: number | null; status: string; start_date: string | null } | null
  // A failed IDOF read is not "uncovered": without the rows the stand-in would show the saved count as Authorized, so a
  // failed read keeps the pre-rule figure (no stand-in).
  const idofs = store && !idofsRes.failed
    ? countLedgerForStore(idofRows, { id: detachmentId, ds_count: store.ds_count, ns_count: store.ns_count, status: store.status, start_date: store.start_date }, idofCoversStore(idofRows))
    : idofRows
  const dsAuthT = authorizedGdsForDateWithTemp(idofs, today, 'day')
  const nsAuthT = authorizedGdsForDateWithTemp(idofs, today, 'night')
  const authorizedTotal = dsAuthT.effective + nsAuthT.effective
  // A permanent requirement a temporary reduction took to ZERO means nobody is
  // required today — not "0% fill". That KPI has no denominator, so it reads
  // as not-applicable (gray, not counted) instead of a red understaffing
  // verdict; any hours actually worked still show in the Manhour Δ cell. A
  // site with no IDOF at all keeps its existing red 0% (a real missing-IDOF
  // signal).
  const reducedToZero = authorizedTotal === 0 && dsAuthT.permanent + nsAuthT.permanent > 0

  const presentOverAuthPct = reducedToZero
    ? null
    : computePresentOverAuthorized(presentToday, authorizedTotal) ?? 0
  const confirmPct = computeConfirmRate(confirmStats.confirmed, confirmStats.total) ?? 0

  const hasTimeData = dtrRows30d > 0
  // Judged against permanent + temporary authorization (owner decision
  // 2026-09-24) — deltaHrs already nets out an approved augmentation /
  // temporary reduction; temporaryHrs is the SEPARATE labelled figure.
  const manhourDeltaHrs = manhourDelta?.deltaHrs ?? 0
  const manhourTemporaryHrs = manhourDelta?.temporaryHrs ?? 0
  const temporaryLabel = manhourTemporaryHrs > 0.05
    ? `+${manhourTemporaryHrs.toFixed(1)}h augmentation`
    : manhourTemporaryHrs < -0.05
      ? `${manhourTemporaryHrs.toFixed(1)}h temp reduction`
      : null

  // Time-record KPIs become null (→ "No data", gray, not counted) when the
  // detachment has no DTR history. Open GRs is independent of timekeeping.
  const kpis = {
    presentOverAuthorizedPct: hasTimeData ? presentOverAuthPct : null,
    manhourDeltaHrs: hasTimeData ? manhourDeltaHrs : null,
    openGuardRequests: openGRsCount,
  }
  const { statuses } = healthPillVariant(kpis)

  const { cells, timeRecordsHidden } = buildHealthCells({
    detachmentId,
    hasTimeData,
    presentToday,
    authorizedTotal,
    presentOverAuthPct,
    soundoffPct,
    confirmPct,
    manhourDeltaHrs,
    temporaryLabel,
    openGRsCount,
    statuses,
    arrivalOverdueToday,
    arrivalCompliance: arrivalComplianceCell
      ? { missedPct: arrivalComplianceCell.missedPct, chronicGuardCount: arrivalComplianceCell.chronicGuardCount }
      : null,
  })

  return (
    <div data-glance="health" className="min-w-0 lg:flex-[3]">
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Detachment health</h3>
        <DetachmentHealthPill kpis={kpis} />
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4">
        {cells.map(({ key, ...c }) => <GlanceCell key={key} {...c} />)}
      </div>
      {timeRecordsHidden && (
        <p className="mt-2 text-xs text-gray-500">
          Time-record figures are hidden: no attendance (DTR) records in the last 30 days, so this site is not enrolled in digital timekeeping.
        </p>
      )}
    </div>
  )
}
