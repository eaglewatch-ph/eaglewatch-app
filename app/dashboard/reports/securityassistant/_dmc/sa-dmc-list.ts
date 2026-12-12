// The all-stores list of the SA DMC print: one row per store the SA owns, with the same status as the single-store page.
// Rows = loadDmcScope (termFloor) -> narrowLoadedDmcScope (NOT withCoverageRead: a covering SA gets no DMC) ∩ dmc_viewer_detachment_ids (write set), so any
// drift between the two fails closed. Reads are batched in chunks of < 100 ids (never one query per store) and filtered to the URL period.
import 'server-only'
import { loadDmcScope, narrowLoadedDmcScope, dmcTermFloor } from '@/lib/dtr/dmc-scope'
import { isAdminRole } from '@/lib/roles'
import { readPeriodAutoCloseEnabled, readGraceDaysDefault } from '@/lib/payroll/period-auto-close-run'
import { UNSIGNED_DMC_FROM, storeOwesPeriod } from '@/lib/dmc/unsigned-dmc-fold'
import { loadClosedPeriods } from '@/lib/detachments/served-on'
import { autoCloseDuePHT, saDmcButtons, SA_DMC_CLIENT_NAMES, type LiveDoc, type SaDmcButton, type SaDmcClientKey } from '@/lib/dmc/sa-dmc-state'

export type SaDmcListRow = {
  detachmentId: string
  name: string
  periodCode: string | null
  periodStatus: 'open' | 'closed' | null
  dueDate: string | null
  /** Closed period only: the payroll DMC is signed or not (a payroll doc not saved yet counts as not signed); null for an open period / no period. */
  signStatus: 'signed' | 'not_signed' | null
  /** payroll_periods.dmc_submission_date, the deadline for the signed copy (closed periods). */
  signDue: string | null
  buttons: SaDmcButton[]
}
export type SaDmcListResult = { ok: true; rows: SaDmcListRow[] } | { ok: false; error: string }

const CHUNK = 90
const chunks = <T,>(a: T[]): T[][] => Array.from({ length: Math.ceil(a.length / CHUNK) }, (_, i) => a.slice(i * CHUNK, (i + 1) * CHUNK))

export async function loadSaDmcList(
  supabase: any,
  args: { userId: string; roles: readonly string[]; clientKey: SaDmcClientKey; saParam: string | null; periodStart: string; periodEnd: string; today: string; admin?: any },
): Promise<SaDmcListResult> {
  if (!args.roles.includes('sa') || isAdminRole(args.roles)) return { ok: false, error: 'Not authorised' }
  const FAIL = { ok: false as const, error: "Couldn't load your stores — try again." }
  try {
    const scope = await loadDmcScope(supabase, {
      userId: args.userId, roles: args.roles, clientName: SA_DMC_CLIENT_NAMES[args.clientKey], saParam: args.saParam,
      termFloor: dmcTermFloor(args.periodStart, args.periodEnd, args.today),
    })
    const narrowed = await narrowLoadedDmcScope(supabase, scope, args.periodStart, args.periodEnd)
    const { data: own, error: ownErr } = await supabase.rpc('dmc_viewer_detachment_ids', { p_for_write: true })
    if (ownErr || !Array.isArray(own)) return FAIL
    const ownSet = new Set<string>(own)
    const stores = narrowed.visibleDetachments.filter((d) => ownSet.has(d.id))
    if (stores.length === 0) return { ok: true, rows: [] }

    const batchIds = [...new Set(stores.map((s) => s.batch_id).filter((b): b is string => !!b))]
    const periods: Array<{ id: string; batch_id: string; period_code: string; start_date: string; end_date: string; status: string; dmc_submission_date: string | null }> = []
    for (const c of chunks(batchIds)) {
      const { data, error, status } = await supabase.from('payroll_periods').select('id, batch_id, period_code, start_date, end_date, status, dmc_submission_date')
        .in('batch_id', c).lte('start_date', args.periodStart).gte('end_date', args.periodStart).order('start_date', { ascending: true }).order('id')
      if (error || status === 0) return FAIL // status 0 = the request never reached the server (data null, no error): not an empty page
      periods.push(...(data ?? []))
    }
    const periodOf = new Map<string, (typeof periods)[number]>()
    for (const p of periods) if (!periodOf.has(p.batch_id)) periodOf.set(p.batch_id, p)

    const docs: Array<LiveDoc & { detachment_id: string; period_code: string; signed_at: string | null }> = []
    for (const c of chunks(stores.map((s) => s.id))) {
      const { data, error, status } = await supabase.from('dmc_documents')
        .select('id, detachment_id, period_code, period_type, client_id, period_start, period_end, pdf_path, created_at, prepared_by_name, signed_at')
        .in('detachment_id', c).in('period_type', ['payroll', 'billing']).is('voided_at', null)
        .lte('period_start', args.periodStart).gte('period_end', args.periodStart).order('id')
      if (error || status === 0) return FAIL
      docs.push(...(data ?? []))
    }

    // Service dates for the signed-copy obligation (same rule as the admin Unsigned DMC tab): the stores' start dates (the scope rows do not
    // carry them) and their closure intervals, active stores included (a reopened store was closed for a while).
    const startOf = new Map<string, string | null>()
    for (const c of chunks(stores.map((s) => s.id))) {
      const { data, error, status } = await supabase.from('detachments').select('id, start_date').in('id', c)
      if (error || status === 0) return FAIL
      for (const r of (data ?? []) as Array<{ id: string; start_date: string | null }>) startOf.set(r.id, r.start_date)
    }
    const closures = await loadClosedPeriods(supabase, stores.map((s) => s.id))

    // Due dates (open periods only): app_settings is admin-only, so the settings are read with the service role after the gate; a failed read = no date.
    let batchReadFailed = false
    let due: { enabled: boolean | null; defaultDays: number | null; overrides: Map<string, number | null> } = { enabled: null, defaultDays: null, overrides: new Map() }
    if (args.admin && periods.some((p) => p.status === 'open')) {
      const [sw, grace, batches] = await Promise.all([
        readPeriodAutoCloseEnabled(args.admin), readGraceDaysDefault(args.admin),
        args.admin.from('payroll_batches').select('id, period_close_grace_days'),
      ])
      batchReadFailed = !!batches?.error
      due = {
        enabled: sw.ok ? sw.enabled : null,
        defaultDays: grace ? grace.days : null,
        overrides: new Map(((batches?.data ?? []) as Array<{ id: string; period_close_grace_days: number | null }>).map((b) => [b.id, b.period_close_grace_days])),
      }
    }

    // The signed-copy check compares the document's client: a failed or empty lookup must fail the list, not mark every signed store unsigned.
    const clientId = await clientIdOf(supabase, args.clientKey)
    if (!clientId) return FAIL
    const rows: SaDmcListRow[] = stores.map((s) => {
      const p = s.batch_id ? periodOf.get(s.batch_id) : undefined
      if (!p) return { detachmentId: s.id, name: s.name, periodCode: null, periodStatus: null, dueDate: null, signStatus: null, signDue: null, buttons: [] }
      const status = p.status === 'closed' ? 'closed' : 'open'
      // A signed copy is owed only for periods from the tracker's launch date (same cutoff as the admin Unsigned DMC tab).
      const owed = status === 'closed' && p.start_date >= UNSIGNED_DMC_FROM
        && storeOwesPeriod({ id: s.id, status: s.status, end_date: s.end_date, start_date: startOf.get(s.id) ?? null }, closures, p.start_date, p.end_date)
      const mine = docs.filter((d) => d.detachment_id === s.id && d.period_code === p.period_code)
      return {
        detachmentId: s.id, name: s.name, periodCode: p.period_code, periodStatus: status,
        dueDate: status === 'open' && !batchReadFailed ? autoCloseDuePHT({ endDate: p.end_date, batchGraceOverride: due.overrides.get(p.batch_id) ?? null, defaultDays: due.defaultDays, enabled: due.enabled }) : null,
        signStatus: owed ? (mine.some((d) => d.period_type === 'payroll' && d.signed_at && d.client_id === clientId && d.period_start === p.start_date && d.period_end === p.end_date) ? 'signed' : 'not_signed') : null,
        signDue: owed ? p.dmc_submission_date ?? null : null,
        buttons: saDmcButtons({
          periodStatus: status,
          target: { clientId, start: p.start_date, end: p.end_date, detachmentId: s.id, periodCode: p.period_code },
          liveDocs: mine,
        }),
      }
    })
    return { ok: true, rows }
  } catch {
    console.error('[sa-dmc] list failed', { period_type: args.clientKey })
    return FAIL
  }
}

async function clientIdOf(supabase: any, clientKey: SaDmcClientKey): Promise<string | null> {
  const { data, error, status } = await supabase.from('clients').select('id').eq('name', SA_DMC_CLIENT_NAMES[clientKey]).maybeSingle()
  if (error || status === 0) return null
  return (data as { id: string } | null)?.id ?? null
}
