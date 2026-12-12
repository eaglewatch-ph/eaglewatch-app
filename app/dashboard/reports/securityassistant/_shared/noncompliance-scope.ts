import type { SupabaseClient } from '@supabase/supabase-js'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { createLoadErrorTracker, type LoadErrorTracker } from '@/lib/deviations/load-error'

/**
 * Which detachments a viewer's Non-compliance numbers cover — extracted verbatim from `noncompliance-loader.ts` so the
 * report pages, the page action and the export action share ONE implementation (Fable F1).
 *
 * `headClientIds` is an explicit input: the report pages and the page + export actions all pass the viewer's head clients
 * (SA viewers outside the admin tier only), so a head SA keeps the whole client and page 1, the summary, page 2, the kind pills
 * and the export always share one scope.
 */
export type NonComplianceScopeParams = {
  supabase: SupabaseClient
  userId: string
  /** The ADMIN TIER only (isAdminRole). A supervisor is NOT admin here: row-scoped RLS returns a supervisor only their own sites'
   *  rows, so they are scoped to their own stores like an SA (see below). */
  isAdmin: boolean
  isSA: boolean
  clientName: 'McDonalds' | 'Planet Sports'
  /** The viewer's head client ids (getHeadClientIds()). When this client is among them an SA viewer is scoped like an
   *  elevated viewer (whole client, SA dropdown free) instead of to their own assignments. Omitted / [] = unchanged. */
  headClientIds?: string[]
  saFilter?: string
  detachmentFilter?: string
}

export type NonComplianceScope = {
  detachments: { id: string; name: string }[]
  saOptions: { id: string; name: string }[]
  /** The detachments the numbers cover (SA / store filter applied). */
  scopeDetachmentIds: string[]
  /** Every detachment of the client, before any SA / store filter (the "All" chip's earliest date is taken over these). */
  clientDetachmentIds: string[]
  currentSaFilter: string | null
  /** The admin tier, or a head of THIS client: the viewers for whom `saFilter` is applied (and the SA dropdown is meaningful). */
  canFilterBySa: boolean
  /** Collects every read that failed. Sources marked `fatal` feed the deviation rows themselves; the rest only decorate. */
  track: LoadErrorTracker
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySupabase = any

export async function resolveNonComplianceScope(p: NonComplianceScopeParams): Promise<NonComplianceScope> {
  const supabase = p.supabase as AnySupabase
  const track = createLoadErrorTracker('noncompliance')

  // 1+2) The client's detachment list, the SA assignment list, and (for SA
  // viewers) the caller's own employee row are independent reads — one
  // parallel round-trip instead of up to four sequential ones. This scope also
  // re-renders inside every deviation-action POST on this page
  // (revalidatePath), so each serial hop shaved here is felt twice. The old
  // clients-by-name lookup is folded into the detachments query as an
  // inner-join filter.
  const [detachmentsRes, saAssignmentsRes, viewerEmpRes] = await Promise.all([
    supabase
      .from('detachments')
      .select('id, name, clients!client_id!inner(id)')
      .eq('clients.name', p.clientName)
      .order('name'),
    supabase
      .from('detachment_supervisors')
      .select('detachment_id, employee_id, employees!inner(id, full_name, employee_type)')
      .eq('employees.employee_type', 'sa'),
    !p.isAdmin
      ? employeeForUser<{ id: string }>(supabase, p.userId, 'id', p.isSA ? { types: ['sa'] } : {})
      : Promise.resolve({ row: null, error: null }),
  ])
  // The detachment list IS the scope: if it fails we fall through to an empty
  // scope, which every downstream read then reports as "nothing in scope".
  track.note('detachments', detachmentsRes.error, { fatal: true })
  // SA attribution only — a failure blanks the "SA in charge" column and the
  // SA dropdown, but for an SA viewer it also collapses their scope, so it is
  // fatal on that path (handled below).
  track.note('SA assignments', saAssignmentsRes.error)
  const detachmentRows = (detachmentsRes.data ?? []) as Array<{ id: string; name: string; clients?: { id: string } | null }>
  const detachments: { id: string; name: string }[] = detachmentRows.map((d) => ({ id: d.id, name: d.name }))
  // Every row is the one client (inner-join filter on its name), so any row's client id is THE client id.
  const resolvedClientId = detachmentRows.find((d) => d.clients?.id)?.clients?.id ?? null
  const headOfThisClient = !!resolvedClientId && (p.headClientIds ?? []).includes(resolvedClientId)
  const clientDetachmentIds = detachments.map((d) => d.id)

  const saAssignmentsRaw = saAssignmentsRes.data
  type SaRow = { id: string; name: string; detachment_ids: string[] }
  const saMap = new Map<string, SaRow>()
  for (const row of (saAssignmentsRaw ?? []) as Array<{
    detachment_id: string
    employee_id: string
    employees: { id: string; full_name: string | null; employee_type: string } | null
  }>) {
    const emp = row.employees
    if (!emp) continue
    if (!clientDetachmentIds.includes(row.detachment_id)) continue
    const cur = saMap.get(emp.id) ?? { id: emp.id, name: emp.full_name ?? '(unnamed SA)', detachment_ids: [] }
    cur.detachment_ids.push(row.detachment_id)
    saMap.set(emp.id, cur)
  }
  const saOptions = [...saMap.values()].sort((a, b) => a.name.localeCompare(b.name)).map((s) => ({ id: s.id, name: s.name }))

  // 3) Determine scope based on role + filters
  let scopeDetachmentIds = clientDetachmentIds
  let currentSaFilter: string | null = null

  if (!p.isAdmin && !headOfThisClient && !p.isSA) {
    // A supervisor with no SA role: their own detachment_supervisors stores, every position (the SA list above only holds SAs).
    // A failed read is fatal (never "no stores" by accident); no employee row is a legitimate empty scope.
    if (viewerEmpRes.error) track.note('your supervisor record', viewerEmpRes.error, { fatal: true })
    scopeDetachmentIds = []
    const supEmpId = viewerEmpRes.row?.id
    if (supEmpId) {
      const own = await supabase.from('detachment_supervisors').select('detachment_id').eq('employee_id', supEmpId)
      track.note('your stores', own.error, { fatal: true })
      const ownIds = new Set(((own.data ?? []) as Array<{ detachment_id: string }>).map((r) => r.detachment_id))
      scopeDetachmentIds = clientDetachmentIds.filter((id) => ownIds.has(id))
    }
  } else if (!p.isAdmin && !headOfThisClient) {
    // An SA's whole scope is derived from these two reads, so on this path a
    // failure in either is fatal — otherwise "your stores didn't load" is
    // indistinguishable from "you have no stores".
    // Matched by user_id OR linked_user_ids (a second login of the same SA) via employeeForUser: no SA
    // employee row, or an ambiguous alias, is a legitimate null (an empty scope below), so any error here
    // is a real failure.
    const viewerErr = viewerEmpRes.error
    if (viewerErr) track.note('your SA record', viewerErr, { fatal: true })
    track.note('SA assignments', saAssignmentsRes.error, { fatal: true })
    const emp = viewerEmpRes.row
    if (emp?.id) {
      currentSaFilter = emp.id
      const sa = saMap.get(emp.id)
      scopeDetachmentIds = (sa?.detachment_ids ?? []).filter((id) => clientDetachmentIds.includes(id))
    } else {
      scopeDetachmentIds = []
    }
  } else if ((p.isAdmin || headOfThisClient) && p.saFilter) {
    const sa = saMap.get(p.saFilter)
    if (sa) {
      currentSaFilter = sa.id
      scopeDetachmentIds = sa.detachment_ids.filter((id) => clientDetachmentIds.includes(id))
    }
  }
  if (p.detachmentFilter) {
    scopeDetachmentIds = [p.detachmentFilter].filter((id) => scopeDetachmentIds.includes(id))
  }

  return { detachments, saOptions, scopeDetachmentIds, clientDetachmentIds, currentSaFilter, canFilterBySa: p.isAdmin || headOfThisClient, track }
}
