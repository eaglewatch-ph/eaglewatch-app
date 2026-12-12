// lib/employees/resignation-notices.ts
// The resignation-letter reminder stage of the daily expiring-documents-sweep (#2607): one SQL call, resignation_notice_run(date). The run itself
// decides who gets what (site SA + HR, once per tier / overdue cycle) and writes the inbox rows; this wrapper passes the PHT day and turns the answer
// into a cron-health verdict with constant wording (h14).
import { todayPHT } from '@/lib/datetime/pht'
import { RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'

export type ResignationNoticeResult = { sent: number; skipped: number; failed: number; noHr: number; disabled: number }

/** The nightly Resignation filing's answer (`resignation_overdue_movement_run`, created by the activation migration). */
export type ResignationMovementResult = {
  filed: number
  withdrawn: number
  cancelled: number
  skipped: number
  failed: number
  noSite: number
  openExit: number
  noticesSkipped: number
  noticeFailed: number
}

/** The filing function is not there. `letterActive`: the resignation_letter document type is live, so the missing function is a fault, not "before activation". */
export type ResignationMovementNotInstalled = { installed: false; letterActive: boolean }

type RpcClient = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> }
type RpcAndTypeClient = RpcClient & {
  from: (table: string) => { select: (cols: string) => { eq: (col: string, v: string) => { maybeSingle: () => PromiseLike<{ data: { is_active?: boolean } | null; error: unknown }> } } }
}

/** PostgREST / Postgres "that function does not exist": between the deploy and the activation migration the public run is not there yet. */
function isMissingFunction(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'PGRST202' || code === '42883'
}

/**
 * The nightly Resignation filing (#2607 ruling f): one SQL call, `resignation_overdue_movement_run(date)`, which files a pending Resignation movement
 * for a guard whose letter's last working day passed, tidies its own stale rows and tells Discipline + Deployment. The function exists only once the
 * activation migration is applied (it creates the public wrapper): until then the answer is `{ installed: false, letterActive: false }`, not a failure. Once the
 * resignation_letter type is active the same answer carries `letterActive: true` (the function went missing after activation: the health verdict degrades it).
 * Any other transport / SQL error throws (the route marks the stage degraded), a failed read of the type flag too; a malformed answer throws.
 */
export async function runResignationOverdueMovements(sb: RpcAndTypeClient, today: string = todayPHT()): Promise<ResignationMovementResult | ResignationMovementNotInstalled> {
  const { data, error } = await sb.rpc('resignation_overdue_movement_run', { p_today: today })
  if (error) {
    if (isMissingFunction(error)) {
      const { data: type, error: typeError } = await sb.from('document_types').select('is_active').eq('key', RESIGNATION_LETTER_DOC_KEY).maybeSingle()
      if (typeError) throw new Error('resignation_letter type read failed')
      return { installed: false, letterActive: type?.is_active === true }
    }
    throw new Error('resignation_overdue_movement_run failed')
  }
  const r = (data ?? {}) as Record<string, unknown>
  const n = (k: string): number => (typeof r[k] === 'number' ? (r[k] as number) : 0)
  if (typeof r.filed !== 'number') throw new Error('resignation_overdue_movement_run returned an unexpected answer')
  return {
    filed: n('filed'), withdrawn: n('withdrawn'), cancelled: n('cancelled'), skipped: n('skipped'), failed: n('failed'),
    noSite: n('no_site'), openExit: n('open_exit'), noticesSkipped: n('notices_skipped'), noticeFailed: n('notice_failed'),
  }
}

/**
 * Cron-health verdict of the filing stage. Degraded: the stage threw, a guard failed, or a notice could not be delivered. NOT degraded, detail only:
 * a guard with no site on record, or a leftover open exit (staff were told / it is in their queue; neither is fixed by a retry), and the pre-activation
 * "not installed yet". "Not installed" while the resignation_letter type is active is degraded: the function went missing after activation, so nothing is filed.
 */
export function resignationOverdueMovementHealth(r: ResignationMovementResult | ResignationMovementNotInstalled | null, err: unknown): { degraded?: true; degraded_detail?: string; detail?: string } {
  const problems: string[] = []
  const notes: string[] = []
  if (err != null) problems.push('resignation_movements_failed')
  if (r && 'installed' in r) (r.letterActive ? problems : notes).push('resignation_movements_not_installed')
  else if (r) {
    if (r.failed > 0) problems.push('resignation_movement_errors')
    if (r.noticeFailed > 0) problems.push('resignation_movement_notice_errors')
    if (r.noSite > 0) notes.push('resignation_movement_no_site')
    if (r.openExit > 0) notes.push('resignation_movement_open_exit')
  }
  return {
    ...(problems.length > 0 ? { degraded: true as const, degraded_detail: problems.join('; ') } : {}),
    ...(notes.length > 0 ? { detail: notes.join('; ') } : {}),
  }
}

/** Calls the nightly run. A transport / SQL error throws (the route marks the stage degraded); a malformed answer counts as a failure. */
export async function runResignationNotices(sb: RpcClient, today: string = todayPHT()): Promise<ResignationNoticeResult> {
  const { data, error } = await sb.rpc('resignation_notice_run', { p_today: today })
  if (error) throw new Error('resignation_notice_run failed')
  const r = (data ?? {}) as Record<string, unknown>
  const n = (k: string): number => (typeof r[k] === 'number' ? (r[k] as number) : 0)
  if (typeof r.sent !== 'number') throw new Error('resignation_notice_run returned an unexpected answer')
  return { sent: n('sent'), skipped: n('skipped'), failed: n('failed'), noHr: n('no_hr'), disabled: n('disabled') }
}

/** Cron-health verdict: any per-recipient failure, or a filing with nobody in HR to tell, degrades the run. */
export function resignationNoticeHealth(r: ResignationNoticeResult | null, err: unknown): { degraded?: true; degraded_detail?: string } {
  const problems: string[] = []
  if (err != null) problems.push('resignation_notices_failed')
  if (r) {
    if (r.failed > 0) problems.push('resignation_notice_errors')
    if (r.noHr > 0) problems.push('resignation_no_hr')
  }
  return problems.length > 0 ? { degraded: true, degraded_detail: problems.join('; ') } : {}
}
