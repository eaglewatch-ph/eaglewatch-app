// lib/dmc/sa-dmc-gate.ts
// The one server gate of the SA DMC print. Invariant 8: requireSAScope, then the store must be in the SQL ownership rule
// (dmc_viewer_detachment_ids, write set), then the period lookup and served-in-period check, all with the SESSION client (RLS-backed).
// Every read error fails closed with a fixed text.
import 'server-only'
import { requireSAScope } from '@/lib/dtr-scope'
import { employeeFullNameForUser } from '@/lib/employees/full-name-for-user'
import { isServedInPeriod, loadClosedPeriods } from '@/lib/detachments/served-on'
import { SA_DMC_CLIENT_NAMES, type SaDmcClientKey } from './sa-dmc-state'

export type SaDmcTarget = {
  userId: string
  userName: string
  supabase: any
  client: { id: string; name: string }
  detachment: { id: string; name: string; batch_id: string | null; status: string }
  period: { id: string; code: string; start: string; end: string; status: 'open' | 'closed'; dueDate: string | null }
}
export type SaDmcTargetResult = { ok: true; data: SaDmcTarget } | { ok: false; error: string }

const NOT_YOURS = "This store isn't one of yours."
const CHECK_FAILED = "Couldn't check this store — try again."
const NO_PERIOD = 'No payroll period found for this store — ask the payroll admin.'
const NOT_OPEN = "This store wasn't open during this period."

export async function resolveSaDmcTarget(input: {
  clientKey: SaDmcClientKey
  detachmentId: string
  periodCode?: string
  periodStart?: string
  periodEnd?: string
}): Promise<SaDmcTargetResult> {
  const scope = await requireSAScope()
  // Admin tier or no `sa` role: not authorised (admins use the admin DMC page).
  if (scope.error || !scope.user || scope.isAdmin || !scope.roles.includes('sa')) return { ok: false, error: 'Not authorised' }
  const sb = scope.supabase as any
  try {
    const { data: ids, error: idsErr } = await sb.rpc('dmc_viewer_detachment_ids', { p_for_write: true })
    if (idsErr) return { ok: false, error: CHECK_FAILED }
    if (!Array.isArray(ids) || !ids.includes(input.detachmentId)) return { ok: false, error: NOT_YOURS }

    const [clientRes, detRes] = await Promise.all([
      sb.from('clients').select('id, name').eq('name', SA_DMC_CLIENT_NAMES[input.clientKey]).maybeSingle(),
      sb.from('detachments').select('id, name, batch_id, status, end_date, client_id').eq('id', input.detachmentId).maybeSingle(),
    ])
    if (clientRes.error || detRes.error) return { ok: false, error: CHECK_FAILED }
    const client = clientRes.data as { id: string; name: string } | null
    const det = detRes.data as { id: string; name: string; batch_id: string | null; status: string; end_date: string | null; client_id: string | null } | null
    if (!client || !det || det.client_id !== client.id) return { ok: false, error: NOT_YOURS }
    if (!det.batch_id) return { ok: false, error: NO_PERIOD }

    let q = sb.from('payroll_periods').select('id, period_code, start_date, end_date, status, dmc_submission_date').eq('batch_id', det.batch_id)
    if (input.periodCode) q = q.eq('period_code', input.periodCode)
    else if (input.periodStart) q = q.lte('start_date', input.periodStart).gte('end_date', input.periodStart)
    else return { ok: false, error: NO_PERIOD }
    const { data: per, error: perErr } = await q.order('start_date', { ascending: true }).limit(1).maybeSingle()
    if (perErr) return { ok: false, error: CHECK_FAILED }
    if (!per) return { ok: false, error: NO_PERIOD }
    const period = per as { id: string; period_code: string; start_date: string; end_date: string; status: string; dmc_submission_date: string | null }

    if (det.status === 'terminated') {
      const closures = await loadClosedPeriods(sb, [det.id])
      if (!isServedInPeriod({ id: det.id, status: det.status, end_date: det.end_date }, closures, period.start_date, period.end_date)) {
        return { ok: false, error: NOT_OPEN }
      }
    }
    const userName = (await employeeFullNameForUser(sb, scope.user.id)) ?? ''
    return {
      ok: true,
      data: {
        userId: scope.user.id,
        userName,
        supabase: sb,
        client: { id: client.id, name: client.name },
        detachment: { id: det.id, name: det.name, batch_id: det.batch_id, status: det.status },
        period: { id: period.id, code: period.period_code, start: period.start_date, end: period.end_date, status: period.status === 'closed' ? 'closed' : 'open', dueDate: period.dmc_submission_date ?? null },
      },
    }
  } catch (e) {
    console.error('[sa-dmc] target lookup failed', { detachment_id: input.detachmentId })
    return { ok: false, error: CHECK_FAILED }
  }
}
