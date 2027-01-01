// app/dashboard/supervisors-portal/manhour-audits/page.tsx
//
// Supervisor Audits tab — lists Crosscheck (biometric×DAR) audits for all
// covered detachments, grouped by (detachment, period) = I3 audit unit.
// Supervisors can justify individual discrepancies or bulk-justify an audit.

import Link from 'next/link'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { groupIntoAudits, isOverdueSLA } from '@/lib/manhour/audits'
import type { AuditViolation, AuditBatch, Audit } from '@/lib/manhour/audits'
import { AuditsClient } from './AuditsClient'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getRequestNow } from '@/lib/datetime/request-now'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { resolveRosterScope, scopeNamesSites, type RosterScopeParams } from '@/lib/supervisors-portal/scope'

export const metadata = { title: 'Manhour Audits' }


export const dynamic = 'force-dynamic'

// Fetch rows in chunks of 50 to respect URL-length limits (CLAUDE.md hard rule).
async function fetchInChunks<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  table: string,
  column: string,
  ids: string[],
  selectStr: string,
  extraFilters?: (q: any) => any,
): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q = (supabase as any).from(table).select(selectStr).in(column, chunk).limit(500)
    if (extraFilters) q = extraFilters(q)
    const { data } = await q
    if (data) out.push(...(data as T[]))
  }
  return out
}

export type DarRow = {
  status_code: string
  time_in: string | null
  time_out: string | null
  unmanned_reason: string | null
  notes: string | null
  photo_urls: string[]
}

export type BioRow = {
  event_type: string
  in_at: string | null
  out_at: string | null
  cluster_size_in: number
  cluster_size_out: number
}

export type ViolationWithRelations = AuditViolation & {
  guard_id: string
  violation_type: string
  violation_data: Record<string, unknown>
  work_date: string
  shift: 'DS' | 'NS'
  supervisor_responded_at: string | null
  employee_name: string | null
  employee_code: string | null
  detachment_name: string | null
  /** Payroll period code (e.g. "0326") derived from work_date × batch_id */
  payrollPeriodCode: string | null
  payrollPeriodStart: string | null
  payrollPeriodEnd: string | null
}

export type AuditWithExtra = Omit<Audit, 'violations'> & {
  violations: ViolationWithRelations[]
  detachmentName: string | null
  slaHours: number
  isOverdue: boolean
  // Serializable lookup keyed `${guard_id}|${work_date}|${shift}`
  darByKey: Record<string, DarRow>
  bioByKey: Record<string, BioRow>
  /** Batch label, e.g. "Batch 3" from payroll_batches.batch_number */
  batchLabel: string | null
  /** Distinct payroll period codes spanned by this audit's violations */
  payrollPeriodCodes: string[]
  /** Earliest start_date among spanned payroll periods */
  payrollPeriodStart: string | null
  /** Latest end_date among spanned payroll periods */
  payrollPeriodEnd: string | null
}

export default async function ManhourAuditsPage({
  searchParams,
}: {
  searchParams: Promise<RosterScopeParams>
}) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()
  // An admin's client-only or legacy ?view=supervisor pick names no sites, so it counts as nothing picked.
  const picked = scopeNamesSites(params, access.isAdmin)
  const supabase = await createClient()

  // Read the SLA via the admin client (service-role) because app_settings has
  // admin-only RLS — supervisors would get null otherwise, causing the SLA to
  // always fall back to the hardcoded 72h even when the owner changed it.
  const adminClient = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: slaRow } = await (adminClient as any)
    .from('app_settings')
    .select('value')
    .eq('key', 'crosscheck_supervisor_response_sla_hours')
    .maybeSingle()
  const slaHours = slaRow?.value ? parseInt(slaRow.value, 10) : 72

  // For supervisors (not admin), union in detachments they're ACTIVELY covering
  // via dar_supervisor_coverage (coverage-only supervisors get the crosscheck
  // notification but land on an empty tab without this because requireSupervisorOrAdminPage
  // only looks at detachment_supervisors, not coverage windows).
  let detachmentIds = access.detachmentIds
  // Covered sites with their client id, so a client pick in the header keeps them.
  let detachments = access.detachments
  if (!access.isAdmin && access.employeeId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: cov, error } = await (supabase as any)
      .from('dar_supervisor_coverage')
      .select('detachment_id, detachments(client_id)')
      .eq('covering_employee_id', access.employeeId)
      .is('revoked_at', null)
    // With a site picked, a silently dropped coverage list would deny a site the caller does cover.
    if (error && picked) throw new Error('Coverage read failed')
    const coverageDetIds: string[] = (cov ?? []).map((r: { detachment_id: string }) => r.detachment_id)
    if (coverageDetIds.length) {
      const merged = new Set([...detachmentIds, ...coverageDetIds])
      detachmentIds = Array.from(merged)
      detachments = [...detachments, ...(cov as { detachment_id: string; detachments: { client_id: string | null } | null }[])
        .map((r) => ({ id: r.detachment_id, name: '', status: '', clientId: r.detachments?.client_id ?? null, clientName: null }))]
    }
  }

  // The header pick narrows the list, the same way as Roster and 201 Files.
  if (picked) {
    const scope = resolveRosterScope(params, { ...access, detachmentIds, detachments })
    if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />
    detachmentIds = scope.scopeIds
  }

  if (!detachmentIds.length) {
    return (
      <div className="max-w-3xl mx-auto p-4">
        <h1 className="text-lg font-semibold mb-2">Manhour Audits</h1>
        <p className="text-sm text-zinc-500">No detachments assigned.</p>
      </div>
    )
  }

  // Query violations (RLS auto-scopes to covered detachments for supervisors;
  // admins see all). We also chunk .in() at 50 for the admin case with many dets.
  const rawViolations = await fetchInChunks<{
    id: string
    detachment_id: string
    import_batch_id: string
    guard_id: string
    work_date: string
    shift: 'DS' | 'NS'
    violation_type: string
    violation_data: Record<string, unknown>
    status: string
    supervisor_response: string | null
    supervisor_responded_at: string | null
    employees: { full_name: string | null; guard_code: string | null } | null
    detachments: { name: string | null } | null
  }>(
    supabase,
    'biometric_violations',
    'detachment_id',
    detachmentIds,
    `id, detachment_id, import_batch_id, guard_id, work_date, shift,
     violation_type, violation_data, status,
     supervisor_response, supervisor_responded_at,
     employees!guard_id(full_name, guard_code),
     detachments!detachment_id(name)`,
    (q: any) => q.neq('status', 'auto_resolved').order('work_date', { ascending: false }),
  )

  // Query matching batches.
  const batchIds = [...new Set(rawViolations.map((v) => v.import_batch_id))]
  const rawBatches: AuditBatch[] = batchIds.length
    ? await fetchInChunks<AuditBatch>(
        supabase,
        'biometric_import_batches',
        'id',
        batchIds,
        'id, detachment_id, period_start, period_end, dar_reconciled_at',
      )
    : []

  // ── Payroll-period context ─────────────────────────────────────────────────
  // Resolve detachment → payroll_batches.batch_number (the "Batch N" label) and
  // map each violation's work_date to its payroll period via payroll_periods.

  // 1. Fetch detachment → payroll_batches linkage for all affected detachments.
  const affectedDetIds = [...new Set(rawViolations.map((v) => v.detachment_id))]

  type DetachmentPayrollBatch = {
    id: string
    batch_id: string | null
  }
  const detBatchRows: DetachmentPayrollBatch[] = affectedDetIds.length
    // pii-read: open-columns — reads id and batch_id, filtered by id
    ? await fetchInChunks<DetachmentPayrollBatch>(
        supabase,
        'detachments',
        'id',
        affectedDetIds,
        'id, batch_id',
      )
    : []

  // Map detachment_id → payroll_batch_id
  const detToBatchId = new Map<string, string>()
  for (const row of detBatchRows) {
    if (row.batch_id) detToBatchId.set(row.id, row.batch_id)
  }

  // 2. Fetch payroll_batches label (batch_number) for the distinct batch IDs.
  const payrollBatchIds = [...new Set(detBatchRows.map((r) => r.batch_id).filter(Boolean) as string[])]

  type PayrollBatchRow = { id: string; batch_number: number }
  const payrollBatchRows: PayrollBatchRow[] = payrollBatchIds.length
    ? await fetchInChunks<PayrollBatchRow>(
        supabase,
        'payroll_batches',
        'id',
        payrollBatchIds,
        'id, batch_number',
      )
    : []

  const payrollBatchById = new Map<string, PayrollBatchRow>()
  for (const b of payrollBatchRows) payrollBatchById.set(b.id, b)

  // 3. Derive the date span across all violations to constrain the payroll_periods fetch.
  let minDate = '9999-12-31'
  let maxDate = '0000-01-01'
  for (const v of rawViolations) {
    if (v.work_date < minDate) minDate = v.work_date
    if (v.work_date > maxDate) maxDate = v.work_date
  }

  // 4. Fetch payroll_periods for all relevant batch IDs, constrained to the date span.
  type PayrollPeriodRow = {
    id: string
    batch_id: string
    period_code: string
    start_date: string
    end_date: string
  }
  const payrollPeriods: PayrollPeriodRow[] = payrollBatchIds.length && minDate <= maxDate
    ? await fetchInChunks<PayrollPeriodRow>(
        supabase,
        'payroll_periods',
        'batch_id',
        payrollBatchIds,
        'id, batch_id, period_code, start_date, end_date',
        // Allow a small window on each side to catch periods that partially overlap.
        (q: any) => q.lte('start_date', maxDate).gte('end_date', minDate),
      )
    : []

  // Build a lookup: for a given (batch_id, work_date) → PayrollPeriodRow
  function findPayrollPeriod(batchId: string, workDate: string): PayrollPeriodRow | null {
    for (const pp of payrollPeriods) {
      if (pp.batch_id === batchId && workDate >= pp.start_date && workDate <= pp.end_date) {
        return pp
      }
    }
    return null
  }

  // ── Shape violations for groupIntoAudits ──────────────────────────────────
  const violations: AuditViolation[] = rawViolations.map((v) => ({
    id: v.id,
    detachment_id: v.detachment_id,
    import_batch_id: v.import_batch_id,
    status: v.status,
    supervisor_response: v.supervisor_response,
  }))

  const audits = groupIntoAudits(violations, rawBatches)

  // For each audit, fetch the period-scoped DAR rows + biometric events for drilldown.
  // Group fetches by batch to avoid N+1 (fetch all at once for Present audits only —
  // Past audits are read-only but we still load them so the drilldown works).
  const allDetachmentPeriods = audits.map((a) => ({
    batchId: a.batchId,
    detachmentId: a.detachmentId,
    periodStart: a.periodStart,
    periodEnd: a.periodEnd,
  }))

  // Build darByKey + bioByKey for each batch.
  // Fetch all DAR rows + bio events per (detachment, period) in parallel.
  type DrilldownMaps = {
    darByKey: Record<string, DarRow>
    bioByKey: Record<string, BioRow>
  }
  const drilldownByBatch = new Map<string, DrilldownMaps>()

  await Promise.all(
    allDetachmentPeriods.map(async ({ batchId, detachmentId, periodStart, periodEnd }) => {
      const [darResult, bioResult] = await Promise.all([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any)
          .from('dar_entries')
          .select('guard_id, work_date, shift, status_code, time_in, time_out, unmanned_reason, notes, photo_urls')
          .eq('detachment_id', detachmentId)
          .gte('work_date', periodStart)
          .lte('work_date', periodEnd),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any)
          .from('biometric_scan_events')
          .select('guard_id, work_date, shift, event_type, in_at, out_at, cluster_size_in, cluster_size_out')
          .eq('import_batch_id', batchId),
      ])

      const darByKey: Record<string, DarRow> = {}
      for (const row of (darResult.data ?? [])) {
        if (row.guard_id) {
          darByKey[`${row.guard_id}|${row.work_date}|${row.shift}`] = {
            status_code: row.status_code ?? '',
            time_in: row.time_in ?? null,
            time_out: row.time_out ?? null,
            unmanned_reason: row.unmanned_reason ?? null,
            notes: row.notes ?? null,
            photo_urls: row.photo_urls ?? [],
          }
        }
      }

      const bioByKey: Record<string, BioRow> = {}
      for (const row of (bioResult.data ?? [])) {
        if (row.guard_id) {
          bioByKey[`${row.guard_id}|${row.work_date}|${row.shift}`] = {
            event_type: row.event_type ?? '',
            in_at: row.in_at ?? null,
            out_at: row.out_at ?? null,
            cluster_size_in: row.cluster_size_in ?? 0,
            cluster_size_out: row.cluster_size_out ?? 0,
          }
        }
      }

      drilldownByBatch.set(batchId, { darByKey, bioByKey })
    }),
  )

  // Build violation map for quick lookup.
  const violationMap = new Map(rawViolations.map((v) => [v.id, v]))

  const now = new Date(getRequestNow())

  // Enrich audits with relations + drilldown data + payroll-period context.
  const enrichedAudits: AuditWithExtra[] = audits.map((audit) => {
    const drilldown = drilldownByBatch.get(audit.batchId) ?? { darByKey: {}, bioByKey: {} }
    const batch = rawBatches.find((b) => b.id === audit.batchId)

    // Resolve payroll batch label for this audit's detachment
    const detPayrollBatchId = detToBatchId.get(audit.detachmentId) ?? null
    const payrollBatch = detPayrollBatchId ? payrollBatchById.get(detPayrollBatchId) ?? null : null
    const batchLabel = payrollBatch ? `Batch ${payrollBatch.batch_number}` : null

    const enrichedViolations: ViolationWithRelations[] = audit.violations.map((av) => {
      const raw = violationMap.get(av.id)
      const workDate = raw?.work_date ?? ''

      // Derive payroll period for this violation's work_date
      const pp = detPayrollBatchId && workDate
        ? findPayrollPeriod(detPayrollBatchId, workDate)
        : null

      return {
        ...av,
        guard_id: raw?.guard_id ?? '',
        violation_type: raw?.violation_type ?? '',
        violation_data: raw?.violation_data ?? {},
        work_date: workDate,
        shift: raw?.shift ?? 'DS',
        supervisor_responded_at: raw?.supervisor_responded_at ?? null,
        employee_name: raw?.employees?.full_name ?? null,
        employee_code: raw?.employees?.guard_code ?? null,
        detachment_name: raw?.detachments?.name ?? null,
        payrollPeriodCode: pp?.period_code ?? null,
        payrollPeriodStart: pp?.start_date ?? null,
        payrollPeriodEnd: pp?.end_date ?? null,
      }
    })

    // Take detachment name from the first violation that has it (all same detachment).
    const detachmentName = enrichedViolations[0]?.detachment_name ?? null

    // Aggregate payroll period codes + date range spanned by this audit's violations
    const ppCodesSet = new Set<string>()
    let auditPPStart: string | null = null
    let auditPPEnd: string | null = null
    for (const v of enrichedViolations) {
      if (v.payrollPeriodCode) ppCodesSet.add(v.payrollPeriodCode)
      if (v.payrollPeriodStart) {
        if (!auditPPStart || v.payrollPeriodStart < auditPPStart) auditPPStart = v.payrollPeriodStart
      }
      if (v.payrollPeriodEnd) {
        if (!auditPPEnd || v.payrollPeriodEnd > auditPPEnd) auditPPEnd = v.payrollPeriodEnd
      }
    }
    const payrollPeriodCodes = [...ppCodesSet].sort()

    const state = audit.awaitingCount > 0
      ? 'awaiting_supervisor'
      : audit.respondedCount > 0
        ? 'responded'
        : 'dispositioned'

    return {
      ...audit,
      violations: enrichedViolations,
      detachmentName,
      slaHours,
      isOverdue: isOverdueSLA(audit.reconciledAt, slaHours, state as 'awaiting_supervisor' | 'responded' | 'dispositioned', now),
      darByKey: drilldown.darByKey,
      bioByKey: drilldown.bioByKey,
      batchLabel,
      payrollPeriodCodes,
      payrollPeriodStart: auditPPStart,
      payrollPeriodEnd: auditPPEnd,
    }
  })

  const presentAudits = enrichedAudits.filter((a) => a.isPresent)
  const pastAudits = enrichedAudits.filter((a) => !a.isPresent)

  return (
    <AuditsClient
      presentAudits={presentAudits}
      pastAudits={pastAudits}
      slaHours={slaHours}
      nav={
        <nav className="flex w-fit overflow-hidden rounded-md border border-gray-200 text-sm">
          <span aria-current="page" className={`inline-flex items-center bg-indigo-600 px-3 py-1 text-white ${TAP_ALWAYS}`}>Audits</span>
          <Link href={portalScopeHref(`${PORTAL_BASE}/manhour-audits/trends`, params)} className={`inline-flex items-center px-3 py-1 text-gray-700 hover:bg-gray-50 ${TAP_ALWAYS}`}>Trends</Link>
        </nav>
      }
    />
  )
}
