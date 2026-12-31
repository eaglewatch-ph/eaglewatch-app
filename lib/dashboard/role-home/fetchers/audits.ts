import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { groupIntoAudits, isOverdueSLA } from '@/lib/manhour/audits'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { AuditViolation, AuditBatch } from '@/lib/manhour/audits'
import { resolveRosterScope, scopeNamesSites, type RosterScopeAccess, type RosterScopeParams } from '@/lib/supervisors-portal/scope'

export type AuditsSummary = { awaiting: number; overdue: number }

const chunk = <T,>(a: T[], n = 50): T[][] =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** Who is looking and what the header picks, to resolve the same sites as the manhour-audits page. */
export type AuditsViewer = { access: RosterScopeAccess & { employeeId: string | null }; params: RosterScopeParams }

/** The sites whose audits this viewer can justify: detachments the supervisor is actively COVERING
 *  (dar_supervisor_coverage) are unioned into their access BEFORE the header pick narrows it. Same resolution as
 *  manhour-audits/page.tsx. These are for audits only: every other portal page refuses a covered site. */
export async function resolveAuditSites({ access, params }: AuditsViewer): Promise<string[]> {
  let { detachmentIds, detachments } = access
  if (!access.isAdmin && access.employeeId) {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: cov, error: covError } = await (supabase as any)
      .from('dar_supervisor_coverage')
      .select('detachment_id, detachments(client_id)')
      .eq('covering_employee_id', access.employeeId)
      .is('revoked_at', null)
    // Every failed read here is thrown: the to-do list must never read it as nothing to justify.
    if (covError) throw new Error(`audit coverage read failed: ${covError.message}`)
    const covered = (cov ?? []) as { detachment_id: string; detachments: { client_id: string | null } | null }[]
    detachmentIds = [...new Set([...detachmentIds, ...covered.map((r) => r.detachment_id)])]
    detachments = [...detachments, ...covered.map((r) => (
      { id: r.detachment_id, name: '', status: '', clientId: r.detachments?.client_id ?? null, clientName: null }))]
  }
  if (!scopeNamesSites(params, access.isAdmin)) return detachmentIds
  const scope = resolveRosterScope(params, { ...access, detachmentIds, detachments })
  return scope.ok ? scope.scopeIds : []
}

/** Count of audits (detachment×period) awaiting this supervisor's justification +
 *  those past SLA. Mirrors the supervisor manhour-audits page (audit-grain): with a `viewer`, the sites come from
 *  resolveAuditSites, so a coverage-only supervisor isn't under-counted and a picked view counts only what the page
 *  lists. Without one, `detIds` are counted as given. */
export async function getMyAuditsCount(
  detIds: string[],
  viewer: AuditsViewer | null = null,
  now = new Date(),
): Promise<AuditsSummary> {
  const supabase = await createClient()

  const scopeIds = viewer ? await resolveAuditSites(viewer) : detIds
  if (scopeIds.length === 0) return { awaiting: 0, overdue: 0 }

  // SLA via service-role (app_settings is admin-only RLS; supervisors get null otherwise).
  const adminClient = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: slaRow, error: slaError } = await (adminClient as any)
    .from('app_settings').select('value')
    .eq('key', 'crosscheck_supervisor_response_sla_hours').maybeSingle()
  if (slaError) throw new Error(`audit SLA read failed: ${slaError.message}`)
  const slaHours = slaRow?.value ? parseInt(slaRow.value, 10) : 72

  // Violations (RLS auto-scopes for supervisors; explicit det filter covers admins too). Chunk .in() at 50.
  const violations: AuditViolation[] = []
  for (const ids of chunk(scopeIds)) {
    // fetchAllRows pages past PostgREST's 1000-row cap so a 50-detachment chunk
    // with many accumulated violations isn't silently truncated.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = await fetchAllRows<AuditViolation>(() => (supabase as any)
      .from('biometric_violations')
      .select('id, detachment_id, import_batch_id, status, supervisor_response')
      .in('detachment_id', ids)
      .neq('status', 'auto_resolved')
      .order('id'))
    for (const v of data) violations.push(v)
  }
  if (violations.length === 0) return { awaiting: 0, overdue: 0 }

  // Matching batches.
  const batchIds = [...new Set(violations.map((v) => v.import_batch_id))]
  const batches: AuditBatch[] = []
  for (const ids of chunk(batchIds)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('biometric_import_batches')
      .select('id, detachment_id, period_start, period_end, dar_reconciled_at')
      .in('id', ids)
    if (error) throw new Error(`audit batches read failed: ${error.message}`)
    for (const b of (data ?? [])) batches.push(b as AuditBatch)
  }

  const audits = groupIntoAudits(violations, batches).filter((a) => a.isPresent)
  let awaiting = 0
  let overdue = 0
  for (const a of audits) {
    const state = a.awaitingCount > 0
      ? 'awaiting_supervisor'
      : a.respondedCount > 0
        ? 'responded'
        : 'dispositioned'
    if (state === 'awaiting_supervisor') awaiting += 1
    if (isOverdueSLA(a.reconciledAt, slaHours, state, now)) overdue += 1
  }
  return { awaiting, overdue }
}
