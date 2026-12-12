// Data loader for the per-detachment Promotion Order (Reiteration of
// Position-Rank) document. The client-safe pure helpers + types live in
// `./format-pure` (no server-only deps); this module re-exports them so
// existing server importers keep a single import site, and adds
// `loadPromotionOrderData` (which needs the Supabase server client).

import { createClient } from '@/lib/supabase/server'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadActiveTiers } from '@/lib/allowance/tiers'
import { loadSupportRates } from '@/lib/allowance/support-rates-server'
import { loadPoolScope } from '@/lib/allowance/pool-scope-loader'
import type { Position, Shift } from '@/lib/allowance/types'
import { positionRank } from '@/lib/allowance/types'
import {
  getPromotionOrderPosition,
  sortByPromotionOrder,
  formatLongDate,
  formatRosterName,
  formatDetachmentLocation,
  type PromotionOrderRow,
  type PromotionOrderSignatory,
  type PromotionOrderData,
} from './format-pure'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// Re-export the client-safe helpers + types so existing importers of this
// module continue to resolve them here.
export {
  getPromotionOrderPosition,
  sortByPromotionOrder,
  formatAllowance,
  formatLongDate,
  formatShortDate,
  formatFilenameDate,
  formatRosterName,
  formatDetachmentLocation,
  isValidPromotionOrderDate,
  promotionOrderNames,
} from './format-pure'
export type {
  PromotionOrderRow,
  PromotionOrderSignatory,
  PromotionOrderData,
} from './format-pure'

/** A query the order needs failed. Thrown (never swallowed into an empty / default order) so callers can show "couldn't load"
 *  instead of a blank sheet that looks real. `cause` carries the Supabase error for server-side logging only. */
export class PromotionOrderLoadError extends Error {
  constructor(public readonly step: string, cause: unknown) {
    super(`Promotion order load failed: ${step}`, { cause })
    this.name = 'PromotionOrderLoadError'
  }
}

function buildReferenceNumber(asOfDate: string, detIds: string[]): string {
  const date = new Date(`${asOfDate}T12:00:00Z`)
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  // Use first 6 hex chars of the first detachment ID as a short cluster slug.
  const slug = (detIds[0] ?? '').replace(/-/g, '').slice(0, 6).toUpperCase() || 'XXXXXX'
  return `PO-${y}${m}${d}-${slug}`
}

function formatGeneratedAt(): string {
  return formatPhtDateTime(new Date(), 'mediumZone')
}

/**
 * Load every row the Promotion Order sheet needs in one go: detachment
 * meta, every assigned supervisor/SA on the detachment, joined to the
 * employee name + supervisor_profiles.allowance_current.
 *
 * `date` defaults to today if `dateOverride` is omitted; the caller may
 * also pass the supervisor's own `promotion_order_date` so the header
 * matches the sheet that triggered the export.
 */
/**
 * Load the Promotion Order data for one OR many detachments. When multiple
 * detachments are passed (typically a cluster of same-DC same-city sites
 * under one company), the document title joins the detachment names with
 * " / " and the personnel table merges all supervisors across them, with
 * the same row sort order applied to the combined list.
 *
 * Locations are joined with " · " between sites.
 *
 * Returns null when no requested detachment exists; throws `PromotionOrderLoadError` when a required query fails.
 */
export async function loadPromotionOrderData(
  detachmentIds: string | string[],
  dateOverride: string | null = null,
  opts?: { fallbackToStoredDate?: boolean },
): Promise<PromotionOrderData | null> {
  const ids = Array.isArray(detachmentIds) ? detachmentIds : [detachmentIds]
  if (ids.length === 0) return null

  const supabase = await createClient()

  // today PHT (UTC+8)
  const today = getRequestTodayPHT()

  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [
    { data: dets, error: detsError },
    { data: rows, error: rowsError },
    { data: sigRows, error: sigError },
  ] = await Promise.all([
    (supabase as any)
      .from('detachments')
      .select('id, name, address_1, address_2, city, promotion_order_date')
      .in('id', ids)
      .order('name'),
    (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, employee_id, position, shift, promotion_order_label, employees!inner(full_name, first_name, last_name, status)')
      // wide-scope-ok: one promotion order's detachments / one supervisor's rows, not a client-wide list
      .in('detachment_id', ids),
    // Signatories are admin-editable per the promotion_order_signatories
    // table (migration 20260514013000). Read in parallel; falls back to
    // the hardcoded list below if the table is empty.
    (supabase as any)
      .from('promotion_order_signatories')
      .select('role_label, name, title, sort_order')
      .eq('active', true)
      .order('sort_order', { ascending: true }),
  ])

  if (detsError) throw new PromotionOrderLoadError('detachments', detsError)
  if (rowsError) throw new PromotionOrderLoadError('assignments', rowsError)
  if (sigError) throw new PromotionOrderLoadError('signatories', sigError)
  if (!dets || dets.length === 0) return null

  // Resolve the effective order date. An explicit `dateOverride` (caller /
  // `?date=`) always wins. Otherwise, for a single detachment, optionally fall
  // back to its stored default (`detachments.promotion_order_date`). A cluster
  // (multiple ids) has no single stored date, so it just uses today.
  const storedDate: string | null =
    opts?.fallbackToStoredDate && ids.length === 1
      ? ((dets as Array<{ id: string; promotion_order_date?: string | null }>)
          .find((d) => d.id === ids[0])?.promotion_order_date ?? null)
      : null
  const effectiveDate: string | null = dateOverride ?? storedDate
  const asOfDate = effectiveDate ?? today

  type Joined = {
    detachment_id: string
    employee_id: string
    position: string | null
    shift: string | null
    promotion_order_label: string | null
    employees: { full_name: string | null; first_name: string | null; last_name: string | null; status: string | null } | null
  }

  // Exclude permanently-out personnel (deceased / dismissed / resigned /
  // backout / awol_permanent) whose `detachment_supervisors` assignment row
  // was never cleared. Without this, a dead or terminated commander with a
  // lingering assignment silently reappears on an official signed order — and
  // wouldn't count toward the sibling/allowance math either. Matches the
  // detachment detail page, which filters the same list via isPermanentOutStatus.
  const allRows = (rows ?? []) as Joined[]
  const supervisorRows = allRows.filter((r) => !isPermanentOutStatus(r.employees?.status))
  const permanentOutCount = new Set(
    allRows.filter((r) => isPermanentOutStatus(r.employees?.status)).map((r) => r.employee_id),
  ).size
  const byEmployee = new Map<string, Joined>()
  for (const r of supervisorRows) {
    const existing = byEmployee.get(r.employee_id)
    if (!existing) {
      byEmployee.set(r.employee_id, r)
    } else {
      // Prefer the highest-rank position (DC → ADC → Supervisor → Reliever → …)
      if (positionRank(r.position) < positionRank(existing.position)) byEmployee.set(r.employee_id, r)
    }
  }

  // Compute allowances through the shared pool-scope path (plan E2): a main's supervisors are judged on the whole pool.
  const detIdsForCompute = Array.from(new Set(supervisorRows.map((r) => r.detachment_id)))
  const empIdsForCompute = Array.from(new Set(supervisorRows.map((r) => r.employee_id)))

  const [pooled, startDatesRes, tiers, supportRates] = await Promise.all([
    // Pool-aware: reads every pool member too, so an order printed for ONE sub still judges the person on the main's pool.
    // stored: 'all' = this reader's LEGACY allowance-row selection (no effective-date filter), kept for every row (E-R6);
    // pool membership is today's topology even for a dated order (E-U1).
    loadPoolScope(supabase, detIdsForCompute, asOfDate, { stored: 'all', topologyDate: today }),
    // Per-person Start Date for the PO sheet (distinct from the PO date).
    (supabase as any)
      .from('supervisor_profiles')
      .select('employee_id, start_date')
      .in('employee_id', empIdsForCompute),
    loadActiveTiers(asOfDate),
    loadSupportRates(),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */

  if (startDatesRes.error) throw new PromotionOrderLoadError('start dates', startDatesRes.error)
  const startDateByEmp = new Map<string, string | null>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ((startDatesRes.data ?? []) as any[]).map((r) => [r.employee_id as string, (r.start_date as string | null) ?? null]),
  )

  type DetMeta = { id: string; name: string; address_1: string | null; address_2: string | null; city: string }
  const detList = (dets ?? []) as DetMeta[]
  // Preserve the input order when caller provided an explicit ordering.
  const orderIndex = new Map(ids.map((id, i) => [id, i]))
  detList.sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999))

  const mapped: PromotionOrderRow[] = Array.from(byEmployee.values()).map((r) => {
    const { result: computed } = pooled.scope.computeAnchored({
      detachmentId: r.detachment_id,
      self: { employee_id: r.employee_id, position: r.position as Position, shift: r.shift as Shift },
      tiers,
      supportRates,
    })
    // Show the actual (client + agency) when one is recorded. Otherwise fall
    // back to the Standard tier / policy label (numeric or literal like
    // "Pro-Rated") so an ADC/DC with a computed standard but no recorded actual
    // shows the standard instead of blank. Blank only when no standard exists.
    const std = computed.standard
    return {
      employee_id: r.employee_id,
      name: formatRosterName(r.employees ?? {}) || '—',
      label: r.promotion_order_label?.trim() || getPromotionOrderPosition(r.position),
      allowance_raw:
        computed.total_actual !== null
          ? String(computed.total_actual)
          : (std != null && std !== '' ? std : null),
      start_date: startDateByEmp.get(r.employee_id) ?? null,
    }
  })

  const sorted = sortByPromotionOrder(mapped)
  const detachmentName = detList.map((d) => d.name).join(' / ')
  const locationParts = detList.map((d) =>
    formatDetachmentLocation([d.address_1, d.address_2, d.city])
  ).filter((s) => s.length > 0)
  const location = locationParts.length > 0 ? locationParts.join(' · ') : '—'

  type SigRow = { role_label: string; name: string; title: string }
  const signatories: PromotionOrderSignatory[] =
    (sigRows && (sigRows as SigRow[]).length > 0)
      ? (sigRows as SigRow[]).map((s) => ({ role_label: s.role_label, name: s.name, title: s.title }))
      // Role/title defaults only: signatory names live in the database, never in code.
      : [
          { role_label: 'Prepared By',      name: '',  title: 'Deployment Manager' },
          { role_label: 'Recommended By',   name: '',  title: 'Operations Manager' },
          { role_label: 'Noted By',         name: '',  title: 'Accounting Manager' },
          { role_label: 'Approved By',      name: '',  title: 'Comptroller' },
          { role_label: 'Approved By',      name: '',  title: 'President' },
        ]

  return {
    detachmentName,
    siteNames: detList.map((d) => d.name),
    location,
    date: formatLongDate(asOfDate),
    dateRaw: effectiveDate,
    asOfDate,
    rows: sorted,
    permanentOutCount,
    signatories,
    referenceNumber: buildReferenceNumber(asOfDate, ids),
    generatedAt: formatGeneratedAt(),
  }
}
