// lib/dmc/unsigned-dmc.ts
// Server loader of the admin "Unsigned DMC" tab: every store of a DMC-enabled client with the payroll periods (from the launch
// date) that still lack a signed live payroll DMC. Reads with the caller's SESSION client (the page gates on manhour-dmc);
// chunked ids (< 100 per .in), paged past 1,000 rows, every error thrown so the page shows one alert and never a partial list.
import 'server-only'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { chunkIds, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadClosedPeriods } from '@/lib/detachments/served-on'
import { foldUnsignedDmc, UNSIGNED_DMC_FROM, type FoldInput, type UnsignedDmcRow } from './unsigned-dmc-fold'

export type UnsignedDmcData = {
  rows: UnsignedDmcRow[]
  clients: Array<{ id: string; name: string }>
  /** detachment id -> employee ids of its Security Assistants (not permanent-out). Used by the overdue reminder cron; the admin tab ignores it. */
  saEmployeeIds: Record<string, string[]>
}

/** `storeIds` (optional) narrows the load to those detachments: the SA home card passes the SA's own write-scope stores. */
export async function loadUnsignedDmc(sb: any, today: string, opts: { storeIds?: readonly string[] } = {}): Promise<UnsignedDmcData> {
  const clients = await fetchAllRows<{ id: string; name: string }>(() => sb.from('clients').select('id, name').eq('is_dmc_enabled', true).order('name', { ascending: true }))
  if (clients.length === 0) return { rows: [], clients, saEmployeeIds: {} }
  const clientName = new Map(clients.map((c) => [c.id, c.name]))

  type DetachmentRow = { id: string; name: string; status: string; end_date: string | null; start_date: string | null; batch_id: string | null; client_id: string }
  const wanted = opts.storeIds ? new Set(opts.storeIds) : null
  // With storeIds the read is narrowed by those ids (the SA home card runs this on every visit); the DMC-client rule is then applied in memory.
  const detachments = wanted
    ? (await selectAllInChunks<DetachmentRow>([...wanted], (chunk) =>
      sb.from('detachments').select('id, name, status, end_date, start_date, batch_id, client_id').in('id', chunk).not('batch_id', 'is', null).order('id', { ascending: true }),
    )).filter((d) => clientName.has(d.client_id))
    : await selectAllInChunks<DetachmentRow>(
      clients.map((c) => c.id),
      (chunk) => sb.from('detachments').select('id, name, status, end_date, start_date, batch_id, client_id').in('client_id', chunk).not('batch_id', 'is', null).order('id', { ascending: true }),
    )
  const stores: FoldInput['stores'] = detachments.map((d) => ({
    id: d.id, name: d.name, status: d.status, end_date: d.end_date, start_date: d.start_date, batch_id: String(d.batch_id), client_id: d.client_id, client_name: clientName.get(d.client_id) ?? '—',
  }))
  if (stores.length === 0) return { rows: [], clients, saEmployeeIds: {} }

  const batchIds = [...new Set(stores.map((s) => s.batch_id))]
  const [periods, docs, closures, saRows] = await Promise.all([
    selectAllInChunks<FoldInput['periods'][number]>(batchIds, (chunk) =>
      sb.from('payroll_periods').select('id, batch_id, period_code, start_date, end_date, status, dmc_submission_date')
        .in('batch_id', chunk).gte('start_date', UNSIGNED_DMC_FROM).lt('end_date', today).order('start_date', { ascending: true })),
    loadLiveDocs(sb, stores.map((s) => s.id)),
    loadClosedPeriods(sb, stores.map((s) => s.id)),
    // A permanent-out SA is not the person to chase (same filter as generateDmc's reviewer lookup). Narrowed to the loaded stores when storeIds is passed.
    wanted
      ? selectAllInChunks<SaRow>(stores.map((st) => st.id), (chunk) => saQuery(sb).in('detachment_id', chunk))
      : fetchAllRows<SaRow>(() => saQuery(sb)),
  ])

  const saByDet = new Map<string, string>()
  const saEmployeeIds: Record<string, string[]> = {}
  for (const a of saRows) {
    if (a.employee_id && (!wanted || wanted.has(a.detachment_id))) (saEmployeeIds[a.detachment_id] ??= []).push(a.employee_id)
    const name = a.employees?.full_name
    if (!name) continue
    const cur = saByDet.get(a.detachment_id)
    if (!cur || name < cur) saByDet.set(a.detachment_id, name)
  }
  return { rows: foldUnsignedDmc({ stores, periods, docs, closures, saByDet }, today), clients, saEmployeeIds }
}

const DOC_PAGE = 1000

type SaRow = { detachment_id: string; employee_id: string; employees: { full_name: string | null } | null }
const saQuery = (sb: any) => sb.from('detachment_supervisors').select('id, detachment_id, employee_id, employees!employee_id!inner(full_name, status)').eq('position', 'Security Assistant')
  .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST).order('id', { ascending: true })

/**
 * Live payroll documents of the stores. Keyset paging (id > last id), not offset: a regeneration between two page reads (void the old
 * row, insert a new one) shifts an offset and would skip a signed row, reporting its store-period as "No DMC saved". Same pattern as the
 * client portal's sign-all list. Any error or status 0 (request never reached the server) is thrown.
 */
async function loadLiveDocs(sb: any, storeIds: string[]): Promise<FoldInput['docs']> {
  const perChunk = await Promise.all(chunkIds(storeIds).map(async (chunk) => {
    const out: FoldInput['docs'] = []
    let lastId: string | null = null
    for (;;) {
      let q = sb.from('dmc_documents').select('id, detachment_id, client_id, period_code, period_start, period_end, period_type, signed_at, voided_at')
        .in('detachment_id', chunk).eq('period_type', 'payroll').is('voided_at', null).gte('period_start', UNSIGNED_DMC_FROM)
        .order('id', { ascending: true }).limit(DOC_PAGE)
      if (lastId) q = q.gt('id', lastId)
      const { data, error, status } = await q
      if (error || status === 0) throw new Error('unsigned-dmc: documents read failed')
      const page = (data ?? []) as Array<FoldInput['docs'][number] & { id: string }>
      out.push(...page)
      if (page.length < DOC_PAGE) return out
      lastId = page[page.length - 1].id
    }
  }))
  return perChunk.flat()
}
