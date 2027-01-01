// The detachment panel's reads, shared by the list row's expanded panel (getDetachmentPanelData) and the command
// drawer (getDetachmentCommandData), which also needs the pool entry for its MDDBDO box. NOT a server action: the
// callers do the clients-section access check first and pass `canSeeHr` (human-resources section view), which
// decides whether the non-DC supervisors' mobile numbers are read at all.
import { authorizedGdsBreakdown, countLedgerForStore, isSavedCountStandIn } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { loadPermanentCoverage } from '@/lib/idof/permanent-coverage'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import type { IdofEntry } from '@/types/master-lists'
import { getCoverageForDetachments, type CoverageEntry } from '@/lib/detachments/coverage'
import { loadMainOfficeId, loadOverdueGuardIds } from '@/lib/staffing/on-duty-loaders'
import type { StaffRow } from '@/lib/staffing/on-duty'
import { bucketsFromStatuses, contactLookupIds, panelPoolFrom, supervisorContactsFromRows, type SupervisorRow } from './panel-data-helpers'
import type { DetachmentPanelData } from './panel-data'
import { createAdminClient } from '@/lib/supabase/admin'

export async function loadDetachmentPanel(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  detachmentId: string,
  today: string,
  canSeeHr: boolean,
): Promise<{ data: DetachmentPanelData; entry: CoverageEntry } | null> {

  const [poolRead, mainOfficeRead, rosterRes, movPendingRes, movFlaggedRes, reqRes, idofRes, itemsRes, iasRes, detRes, supRes, coverageRead] = await Promise.all([
    // Both throw on a failed read (never a short, silent result); turned into a "could not load" below.
    getCoverageForDetachments(supabase, [detachmentId], today, { withRelievers: true }).then(
      (m) => ({ ok: true as const, entry: m.get(detachmentId) }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    loadMainOfficeId(supabase).then(
      (id) => ({ ok: true as const, id }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    // lint:employee-columns — the column list must stay a string literal at the read site.
    (supabase as any)
      .from('employees')
      .select('id, status, employee_type, detachment_id')
      .eq('detachment_id', detachmentId)
      .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`),

    (supabase as any)
      .from('guard_movement_reports')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .eq('review_status', 'pending'),

    (supabase as any)
      .from('guard_movement_reports')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .in('review_status', ['flagged', 'needs_review']),

    (supabase as any)
      .from('guard_requests')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .in('status', ['pending', 'flagged']),

    (supabase as any)
      .from('idof_entries')
      .select('*')
      .eq('detachment_id', detachmentId)
      .lte('start_date', today)
      .or(`end_date.is.null,end_date.gte.${today}`),

    (supabase as any)
      .from('guard_movement_reports')
      .select(
        'id, employees!guard_id(full_name), movement_type, review_status, created_at',
      )
      .eq('detachment_id', detachmentId)
      .in('review_status', ['pending', 'flagged', 'needs_review'])
      .order('review_status', { ascending: true })
      .order('created_at', { ascending: false })
      .limit(3),

    // Open (un-voided) IAS / discipline records for this detachment.
    (supabase as any)
      .from('ias_records')
      .select('id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .is('voided_at', null),

    // Site phone for the contacts quick view, read by the server: both callers admit the admin tier with the Clients view.
    (createAdminClient() as any)
      .from('detachments')
      .select('contact_number, ds_count, ns_count, status, start_date')
      .eq('id', detachmentId)
      .maybeSingle(),

    // Everyone assigned to the site (the strip leads with the DC). Their
    // contact_number is closed to `authenticated` by the employees column
    // grant, so it is filled in below through loadEmployeePii — the same
    // split the map pin popup uses.
    (supabase as any)
      .from('detachment_supervisors')
      .select('position, shift, employees!employee_id(id, full_name, status)')
      .eq('detachment_id', detachmentId),

    // (b) the IDOF read above is date-filtered (rows valid today), so "is the store covered" is the date-free permanent read.
    loadPermanentCoverage(supabase, [detachmentId]).then(
      (covered) => ({ ok: true as const, covered: covered.has(detachmentId) }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ])

  if (!poolRead.ok || !poolRead.entry) {
    console.error('[detachment-panel] pool coverage read failed', { detachmentId, error: poolRead.ok ? null : poolRead.error })
    return null
  }
  if (!mainOfficeRead.ok) {
    console.error('[detachment-panel] main office read failed', { detachmentId, error: mainOfficeRead.error })
    return null
  }
  if (!coverageRead.ok) {
    console.error('[detachment-panel] permanent coverage read failed', { detachmentId, error: coverageRead.error })
    return null
  }
  if (rosterRes.error) return null
  if (movPendingRes.error) return null
  if (movFlaggedRes.error) return null
  if (reqRes.error) return null

  const employees: StaffRow[] = rosterRes.data ?? []
  let overdueIds: Set<string>
  try {
    // ALL of this detachment's people (one small detachment): the leave / AWOL buckets flip an overdue guard
    // on leave or suspended too, exactly like the roster does.
    overdueIds = await loadOverdueGuardIds(supabase, employees.map((e) => e.id))
  } catch (error) {
    console.error('[detachment-panel] overdue read failed', { detachmentId, error })
    return null
  }
  const rosterCounts = bucketsFromStatuses(employees, { overdueIds, mainOfficeId: mainOfficeRead.id })
  const pool = panelPoolFrom(poolRead.entry)

  const idofEntries: IdofEntry[] = idofRes.data ?? []
  // The COUNT ledger feeds the breakdown (a saved-count store shows its saved ds/ns, like its pin); validUntil and every
  // IDOF line stay on the REAL rows. The store read is required (like the pool's): a failure fails the panel, never a pre-rule figure.
  if (detRes.error) {
    console.error('[detachment-panel] store read failed', { detachmentId, error: detRes.error })
    return null
  }
  const store = (detRes.data as { ds_count: number | null; ns_count: number | null; status: string; start_date: string | null } | null)
  const countLedger = store
    ? countLedgerForStore(idofEntries, { id: detachmentId, ds_count: store.ds_count, ns_count: store.ns_count, status: store.status, start_date: store.start_date }, coverageRead.covered)
    : idofEntries
  let idof: DetachmentPanelData['idof'] = null
  if (countLedger.length > 0) {
    // Split permanent (regular) vs temporary (augmentation) posts per shift —
    // the same breakdown the masterlist Required-cell tooltip surfaces.
    const dsB = authorizedGdsBreakdown(countLedger, today, 'day')
    const nsB = authorizedGdsBreakdown(countLedger, today, 'night')
    const withEnd = idofEntries.filter((e) => e.end_date).sort((a, b) =>
      (a.end_date! < b.end_date! ? -1 : 1),
    )
    idof = {
      ds: dsB.permanent,
      ns: nsB.permanent,
      dsAug: dsB.temporary,
      nsAug: nsB.temporary,
      validUntil: withEnd[0]?.end_date ?? null,
      savedCount: countLedger.some(isSavedCountStandIn),
    }
  }

  const pendingItems = (itemsRes.data ?? []).map((m: any) => ({
    id: m.id,
    guardName: (m.employees as any)?.full_name ?? '—',
    movementType: m.movement_type ?? '—',
    status: m.review_status as 'pending' | 'flagged' | 'needs_review',
    createdAt: m.created_at as string,
  }))

  // Contacts are a best-effort enrichment: a failed read is flagged for the
  // strip to report, rather than failing the whole panel.
  const sup = supRes.error
    ? { commanders: [], others: [] }
    : supervisorContactsFromRows((supRes.data ?? []) as SupervisorRow[], isPermanentOutStatus)
  let numbersFailed = false
  const pii = await loadEmployeePii(
    contactLookupIds(sup, canSeeHr),
    ['contact_number'],
    'getDetachmentPanelData: canViewSection(clients)',
  ).catch((e: unknown) => {
    console.error('[detachment-panel] supervisor contact lookup failed', e)
    numbersFailed = true
    return new Map<string, { contact_number: string | null }>()
  })
  const numberOf = (id: string) => pii.get(id)?.contact_number?.trim() || null
  if (detRes.error) console.error('[detachment-panel] detachment phone read failed', detRes.error)
  if (supRes.error) console.error('[detachment-panel] supervisor read failed', supRes.error)
  const contacts: DetachmentPanelData['contacts'] = {
    detachmentPhone: detRes.error ? null : (detRes.data as { contact_number: string | null } | null)?.contact_number?.trim() || null,
    phoneFailed: !!detRes.error,
    commanders: sup.commanders.map((c) => ({ ...c, contact: numberOf(c.id) })),
    others: sup.others.map((o) => ({ ...o, contact: numberOf(o.id) })),
    supervisorsFailed: !!supRes.error,
    numbersFailed,
    otherNumbersVisible: canSeeHr,
    canOpenProfile: canSeeHr,
  }

  return {
    data: {
      rosterCounts,
      pool,
      idof,
      pendingMovements: movPendingRes.count ?? 0,
      flaggedMovements: movFlaggedRes.count ?? 0,
      pendingRequests: reqRes.count ?? 0,
      openIas: iasRes?.count ?? 0,
      pendingItems,
      contacts,
    },
    entry: poolRead.entry,
  }
}
