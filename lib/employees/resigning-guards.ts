// lib/employees/resigning-guards.ts
// The Resigning Guards list (#2607): every guard with a LIVE resignation letter, plus those who left in the last 60 days whose original paper is not
// with HR. Reads with the CALLER's client (RLS applies: the page sits under the Deployment section). Never writes.
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { chunkIds, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadAllCopyStatus, COPY_STATUS_EXPORT_PAGE } from '@/lib/doc201/copy-status'
import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { RESIGNATION_LETTER_DOC_KEY, RESIGNATION_TERMINAL_STATUSES } from '@/lib/employees/documents-pure'
import {
  checkFlag, isFilingLive, lastDayStatus, leftSiteId, paperFromCopyRow, sortRows, type ResigningRow,
} from '@/lib/employees/resigning-guards-pure'

/** Left within this many days still shows while the original is not with HR. */
export const LEFT_WINDOW_DAYS = 60

type LetterRec = { id: string; employee_id: string; expiry_date: string | null; filing_id: string | null; filing_epoch: number | null; filed_at: string | null; filing_site_id: string | null; generation: string | null }
type Emp = { id: string; full_name: string | null; guard_code: string | null; status: string | null; detachment_id: string | null }

export async function loadResigningGuards(supabase: any, today: string): Promise<ResigningRow[]> {
  const { data: type, error: typeError } = await supabase.from('document_types').select('id').eq('key', RESIGNATION_LETTER_DOC_KEY).maybeSingle()
  if (typeError) throw typeError
  if (!type?.id) return []

  const letters = await fetchAllRows<LetterRec>(() => supabase.from('employee_document_records')
    .select('id, employee_id, expiry_date, filing_id, filing_epoch, filed_at, filing_site_id, generation')
    .eq('document_type_id', type.id).not('filing_id', 'is', null).not('expiry_date', 'is', null))
  if (letters.length === 0) return []
  const ids = [...new Set(letters.map((l) => l.employee_id))]

  const { data: label, error: labelError } = await supabase.from('non_conforming_tag_labels').select('id').eq('system_key', 'demand_pending_resignation').maybeSingle()
  if (labelError || !label?.id) throw labelError ?? new Error('Pending Resignation label missing')
  const [emps, epochs, tags] = await Promise.all([
    selectAllInChunks<Emp>(ids, (c) => supabase.from('employees').select('id, full_name, guard_code, status, detachment_id').in('id', c)),
    selectAllInChunks<{ employee_id: string; epoch: number; last_exit_at: string | null }>(ids, (c) => supabase.from('employee_resignation_epochs').select('employee_id, epoch, last_exit_at').in('employee_id', c), { tiebreak: 'employee_id' }),
    selectAllInChunks<{ id: string; employee_id: string }>(ids, (c) => supabase.from('non_conforming_tags')
      .select('id, employee_id').in('employee_id', c).is('resolved_at', null).eq('label_id', label.id)),
  ])
  const empById = new Map(emps.map((e) => [e.id, e]))
  const epochById = new Map(epochs.map((e) => [e.employee_id, e]))
  const tagged = new Set(tags.map((t) => t.employee_id))

  // paper: the hard-copy projection of the letter key, paged by id chunks (loadAllCopyStatus pages each chunk past 100 rows)
  const copyChunks: string[][] = []
  for (let i = 0; i < ids.length; i += 50) copyChunks.push(ids.slice(i, i + 50))
  const copyRows = (await Promise.all(copyChunks.map((chunk) => loadAllCopyStatus(supabase, { today, employeeIds: chunk }, COPY_STATUS_EXPORT_PAGE)))).flat()
  const copyByEmp = new Map<string, CopyStatusRow>()
  for (const r of copyRows) if (r.doc_key === RESIGNATION_LETTER_DOC_KEY && r.lane === 'current') copyByEmp.set(r.employee_id, r)

  // who left: the exit episode's site (latest ended episode), for the "left" section only
  const leftIds = letters.filter((l) => {
    const e = empById.get(l.employee_id)
    return !!e?.status && RESIGNATION_TERMINAL_STATUSES.includes(e.status)
  }).map((l) => l.employee_id)
  const episodes = await selectAllInChunks<{ employee_id: string; detachment_id: string | null; end_date: string | null }>(
    leftIds, (c) => supabase.from('employee_employment_episodes').select('employee_id, detachment_id, end_date').in('employee_id', c).not('end_date', 'is', null), { tiebreak: 'id' })
  const episodeSite = new Map<string, string | null>()
  for (const ep of [...episodes].sort((a, b) => (a.end_date ?? '').localeCompare(b.end_date ?? ''))) episodeSite.set(ep.employee_id, ep.detachment_id)

  const cutoff = addDaysPHT(today, -LEFT_WINDOW_DAYS)
  type Pre = { l: LetterRec; e: Emp; live: boolean; section: 'resigning' | 'left'; siteId: string | null }
  const pre: Pre[] = []
  for (const l of letters) {
    const e = empById.get(l.employee_id)
    if (!e || !l.expiry_date) continue
    const ep = epochById.get(l.employee_id)
    const live = isFilingLive(l, e.status, ep?.epoch ?? 0)
    const terminal = !!e.status && RESIGNATION_TERMINAL_STATUSES.includes(e.status)
    if (live) { pre.push({ l, e, live, section: 'resigning', siteId: e.detachment_id }); continue }
    // not live: shown when the guard is active again with a future last day ("To check"), or left recently (filed in the epoch that just ended)
    if (!terminal && l.expiry_date >= today) { pre.push({ l, e, live, section: 'resigning', siteId: e.detachment_id }); continue }
    const exitedAt = ep?.last_exit_at ? phtDateOf(ep.last_exit_at) : null   // a timestamptz instant: its PHT calendar day, not its UTC slice
    if (terminal && exitedAt && exitedAt >= cutoff && l.filing_epoch === (ep?.epoch ?? 0) - 1) {
      pre.push({ l, e, live, section: 'left', siteId: leftSiteId(episodeSite.get(l.employee_id) ?? null, l.filing_site_id) })
    }
  }

  const siteIds = [...new Set(pre.map((p) => p.siteId).filter((s): s is string => !!s))]
  const [sites, sas] = await Promise.all([
    selectAllInChunks<{ id: string; name: string }>(siteIds, (c) => supabase.from('detachments').select('id, name').in('id', c)),
    selectAllInChunks<{ id: string; detachment_id: string; employees: { full_name: string | null } | null }>(siteIds,
      (c) => supabase.from('detachment_supervisors').select('id, detachment_id, employees!employee_id(full_name)').in('detachment_id', c)),
  ])
  const siteName = new Map(sites.map((s) => [s.id, s.name]))
  const saBySite = new Map<string, string[]>()
  for (const s of sas) if (s.employees?.full_name) saBySite.set(s.detachment_id, [...(saBySite.get(s.detachment_id) ?? []), s.employees.full_name])

  // the projection (doc201_copy_rows) leaves out every terminal employee, so a guard who has left has no projection row: read the receipt itself
  // (doc201_hard_copy_latest_many, invoker: the single-guard function per id, 100 guards a call, #2768) instead of reading "no row" as "paper
  // missing". The receipt writer takes an exited guard (it looks the letter record up by employee + type, never by status), so "Mark original
  // received" works for them through a row built from that receipt.
  const noCopy = [...new Set(pre.filter((p) => !copyByEmp.has(p.l.employee_id)).map((p) => p.l.employee_id))]
  const latestByEmp = new Map<string, { id: number; action: string; for_generation: string | null }>()
  await Promise.all(chunkIds(noCopy, 100).map(async (ids) => {
    const { data, error, status } = await supabase.rpc('doc201_hard_copy_latest_many', { p_employee_ids: ids, p_doc_key: RESIGNATION_LETTER_DOC_KEY })
    if (error) throw error
    // an error-less status 0 or a non-array answer is a failed read, never "no receipts" (same contract as loadCopyStatusSnapshot)
    if (status === 0 || !Array.isArray(data)) throw new Error('doc201_hard_copy_latest_many: expected a JSON array')
    for (const r of data as Array<{ employee_id: string; id: number; action: string; for_generation: string | null }>) {
      latestByEmp.set(r.employee_id, { id: r.id, action: r.action, for_generation: r.for_generation })
    }
  }))

  const rows: ResigningRow[] = []
  for (const p of pre) {
    const copy = copyByEmp.get(p.l.employee_id)
    let { paper, by } = paperFromCopyRow(copy)
    let copyRows: CopyStatusRow[] = copy ? [copy] : []
    if (!copy) {
      const latest = latestByEmp.get(p.l.employee_id)
      // a receipt counts (and is the receipt target) only for THIS generation: the writer expects none for an older one
      const received = latest?.action === 'received' && latest.for_generation === p.l.generation
      paper = received ? 'with_hr' : 'not_with_hr'
      by = null
      copyRows = [{ employee_id: p.l.employee_id, doc_key: RESIGNATION_LETTER_DOC_KEY, lane: 'current', lane_state: 'active', generation: p.l.generation,
        expiry_date: p.l.expiry_date, hard_receipt_id: received ? latest.id : null } as unknown as CopyStatusRow]
    }
    if (p.section === 'left' && paper === 'with_hr') continue   // the original reached HR: nothing left to chase
    const { daysLeft, status } = lastDayStatus(p.l.expiry_date!, today)
    rows.push({
      employeeId: p.l.employee_id, name: p.e.full_name ?? 'Unnamed', guardCode: p.e.guard_code,
      siteId: p.siteId, siteName: p.siteId ? (siteName.get(p.siteId) ?? 'No site') : 'No site', saNames: p.siteId ? (saBySite.get(p.siteId) ?? []) : [],
      lastDay: p.l.expiry_date!, filedAt: p.l.filed_at, daysLeft, status, paper, paperBy: by, copyRows,
      flag: p.section === 'resigning'
        ? checkFlag({ live: p.live, hasOpenTag: tagged.has(p.l.employee_id), employeeActive: !!p.e.status && !RESIGNATION_TERMINAL_STATUSES.includes(p.e.status), lastDay: p.l.expiry_date!, today })
        : null,
      section: p.section,
    })
  }
  return sortRows(rows)
}
