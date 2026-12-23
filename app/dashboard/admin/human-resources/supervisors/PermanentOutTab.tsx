// Server component — record of permanent-out (Tier IV) supervisors / SAs.
// Reads live from employees (authoritative), joined to their supervising
// assignment (detachment_supervisors) for position + detachment + allowance,
// and to employees_status_audit for the date they went out.
// Going permanent-out deletes the person's detachment_supervisors rows
// (trg_clear_supervisor_assignment_on_permanent_out), and employees.detachment_id is
// normally empty by then too, so the fallbacks below recover what survives:
// detachment = assignment, else the latest
// allowance record, else employees.detachment_id, else the last closed episode;
// position = assignment, else employees.position.
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { formatAllowance } from '@/lib/allowance/format'
import { positionRank } from '@/lib/allowance/types'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { getLastClosedDetachments, type LastClosedDetachment } from '@/lib/episodes/effective-detachment'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { loadFailedText } from '@/lib/ui/failure-text'

// Date-only render in PHT — timestamp column, so timeZone is required (CLAUDE.md tz rule).
function fmtDateOut(ts: string | null | undefined): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
  })
}

const PAGE_SIZE = 50

function LoadFailed() {
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      {loadFailedText('the permanent-out record')}
    </div>
  )
}

export default async function PermanentOutTab({ page }: { page: number }) {
  const supabase = await createClient()

  // Base: every permanent-out supervisor/SA (guarantees people with no
  // assignment). Paginated — the record grows unbounded, and the chunked
  // lookups below then only run for the visible page's ids.
  // Head-count first so the requested page can be clamped to the real total:
  // a stale/hand-edited ?page= would otherwise push .range() out of bounds,
  // PostgREST errors, and the tab would render the record as empty.
  const { count, error: countError } = await (supabase as any)
    .from('employees')
    .select('id', { count: 'exact', head: true })
    .in('employee_type', ['supervisor', 'sa'])
    .in('status', [...EMPLOYEE_INACTIVE_STATUSES])
  // A failed head count would clamp to page 1 of 1 and show a short record as if it were complete.
  if (countError) {
    console.error('[permanent-out] could not count the record', { error: countError })
    return <LoadFailed />
  }
  const pages = Math.max(1, Math.ceil((count ?? 0) / PAGE_SIZE))
  const safePage = Math.min(Math.max(1, Math.floor(page) || 1), pages)
  const { data: empRows, error: empError } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status, position, detachment_id, detachments!detachment_id(name)')
    .in('employee_type', ['supervisor', 'sa'])
    .in('status', [...EMPLOYEE_INACTIVE_STATUSES])
    .order('full_name')
    .order('id') // unique tiebreak (h17): equal names must not repeat or vanish across pages
    .range((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE - 1)
  if (empError) {
    console.error('[permanent-out] could not read the record', { error: empError })
    return <LoadFailed />
  }
  const employees = (empRows ?? []) as any[]
  const empIds = employees.map((e) => e.id as string)

  // Assignments (position + detachment), allowance, and date-out. Chunked by
  // employee_id (permanent record grows unbounded); per-employee rows stay
  // within one chunk so the ordering-dependent dedup below is unaffected.
  // selectAllInChunks short-circuits on empty ids and THROWS on a failed read: a swallowed one would show blank Position /
  // Allowance / Date out cells, which read as "none received". Unique `id` tiebreak is appended after the orders below.
  let loaded: [any[], any[], any[]]
  let episodeByEmp: Map<string, LastClosedDetachment>
  try {
    loaded = await Promise.all([
    selectAllInChunks<any>(empIds, (chunk) =>
      (supabase as any)
        .from('detachment_supervisors')
        .select('employee_id, position, detachment_id, detachments!detachment_id(name)')
        .in('employee_id', chunk)),
    selectAllInChunks<any>(empIds, (chunk) =>
      (supabase as any)
        .from('detachment_supervisor_allowance')
        .select('employee_id, detachment_id, client_subsidized, agency_subsidized, detachments!detachment_id(name)')
        .in('employee_id', chunk)
        // Effective-dated: order ascending so the last write into allowByKey wins
        // = the latest range (the "before permanent out" figure).
        .order('effective_from', { ascending: true })
        // same start: the later-updated row wins, then the greater id (the paging tiebreak): as security-assistants/page.tsx
        .order('updated_at', { ascending: true, nullsFirst: true })),
    selectAllInChunks<any>(empIds, (chunk) =>
      (supabase as any)
        .from('employees_status_audit')
        .select('employee_id, new_status, changed_at')
        .in('employee_id', chunk)
        .in('new_status', [...EMPLOYEE_INACTIVE_STATUSES])
        .order('changed_at', { ascending: false })),
    ])
    // Last closed episode, only for people none of the other sources name a detachment for. Inside the try: a swallowed
    // failure would show blank Last Detachment cells, which read as "never assigned".
    const named = new Set<string>([...loaded[0], ...loaded[1]].map((r) => r.employee_id))
    for (const e of employees) if (e.detachment_id) named.add(e.id)
    episodeByEmp = await getLastClosedDetachments(supabase, empIds.filter((id) => !named.has(id)))
  } catch (error) {
    console.error('[permanent-out] could not read the assignments, allowance, employment history or date out', { error })
    return <LoadFailed />
  }
  const [dsRows, allowanceRows, auditRows] = loaded

  // Primary assignment per employee = highest rank (lowest positionRank number).
  type Primary = { position: string | null; detachment_id: string | null; detachment_name: string | null }
  const primaryByEmp = new Map<string, Primary>()
  const assignCountByEmp = new Map<string, number>()
  for (const r of dsRows) {
    assignCountByEmp.set(r.employee_id, (assignCountByEmp.get(r.employee_id) ?? 0) + 1)
    const cur = primaryByEmp.get(r.employee_id)
    if (!cur || positionRank(r.position) < positionRank(cur.position)) {
      primaryByEmp.set(r.employee_id, {
        position: r.position ?? null,
        detachment_id: r.detachment_id ?? null,
        detachment_name: r.detachments?.name ?? null,
      })
    }
  }

  const allowByKey = new Map<string, { client: string | null; agency: string | null }>()
  // rows are ordered ascending → the last per employee is the latest record; its detachment is the fallback "last detachment".
  const latestAllowDetByEmp = new Map<string, { id: string; name: string | null }>()
  for (const a of allowanceRows) {
    latestAllowDetByEmp.set(a.employee_id, { id: a.detachment_id, name: a.detachments?.name ?? null })
    allowByKey.set(`${a.detachment_id}:${a.employee_id}`, {
      client: a.client_subsidized ?? null,
      agency: a.agency_subsidized ?? null,
    })
  }

  const dateOutByEmp = new Map<string, string>()
  for (const r of auditRows) {
    // rows are ordered changed_at DESC → first seen per employee is the latest.
    if (!dateOutByEmp.has(r.employee_id)) dateOutByEmp.set(r.employee_id, r.changed_at)
  }

  return (
    <div className="mt-3 bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="overflow-auto overscroll-contain max-h-[calc(100dvh-220px)]">
        <table className="w-full text-sm">
          <thead className="text-[11px] uppercase tracking-wide text-slate-500">
            <tr>
              <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold">Person</th>
              <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Status</th>
              <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Last Detachment</th>
              <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Position</th>
              <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Allowance received</th>
              <th className="sticky top-0 z-30 bg-slate-50 border-b border-slate-200 text-left px-3 py-2 font-semibold whitespace-nowrap">Date out</th>
            </tr>
          </thead>
          <tbody>
            {employees.map((e) => {
              const primary = primaryByEmp.get(e.id)
              const latestAllow = latestAllowDetByEmp.get(e.id)
              const episode = episodeByEmp.get(e.id)
              const detId = primary?.detachment_id ?? latestAllow?.id ?? e.detachment_id ?? episode?.detachmentId ?? null
              const detName = primary?.detachment_id ? primary.detachment_name
                : latestAllow ? latestAllow.name
                : e.detachment_id ? (e.detachments?.name ?? null)
                : (episode?.detachmentName ?? null)
              const extra = (assignCountByEmp.get(e.id) ?? 0) - 1
              const allow = detId ? allowByKey.get(`${detId}:${e.id}`) : undefined
              const hasAllow = allow && (allow.client || allow.agency)
              return (
                <tr key={e.id} className="border-t border-slate-100 hover:bg-slate-50/60 transition-colors">
                  <td className="px-3 py-1.5 text-slate-900">
                    <Link
                      href={`/dashboard/admin/human-resources/employees/${e.id}`}
                      className={cn(TAP_MD, 'inline-flex items-center font-medium text-slate-900 hover:text-blue-700 hover:underline transition-colors')}
                    >
                      {e.full_name ?? '—'}
                    </Link>
                    {e.guard_code && (
                      <span className="ml-2 font-mono text-[11px] text-slate-400 tabular-nums" translate="no">{e.guard_code}</span>
                    )}
                  </td>
                  <td className="px-3 py-1.5 whitespace-nowrap">
                    <EmployeeStatusPill status={e.status} />
                  </td>
                  <td className="px-3 py-1.5 whitespace-nowrap">
                    {detName ? (
                      detId ? (
                        <Link href={`/dashboard/admin/clients/detachments/${detId}`} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:text-blue-900 hover:underline')}>
                          {detName}
                        </Link>
                      ) : detName
                    ) : <span className="text-slate-300">—</span>}
                    {extra > 0 && <span className="ml-1 text-[11px] text-slate-400">+{extra} more</span>}
                  </td>
                  <td className="px-3 py-1.5 whitespace-nowrap text-slate-700">
                    {primary?.position ?? e.position ?? <span className="text-slate-300">—</span>}
                  </td>
                  <td className="px-3 py-1.5 whitespace-nowrap text-slate-700 tabular-nums">
                    {hasAllow ? (
                      <span className="inline-flex flex-col leading-tight">
                        {allow?.client && <span>{formatAllowance(allow.client)} <span className="text-[11px] text-slate-400">client</span></span>}
                        {allow?.agency && <span>{formatAllowance(allow.agency)} <span className="text-[11px] text-slate-400">agency</span></span>}
                      </span>
                    ) : <span className="text-slate-300">—</span>}
                  </td>
                  <td className="px-3 py-1.5 whitespace-nowrap text-slate-600 tabular-nums">
                    {fmtDateOut(dateOutByEmp.get(e.id))}
                  </td>
                </tr>
              )
            })}
            {employees.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-12 text-center text-slate-400 text-sm">
                  No permanent-out supervisors on record.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <div className="flex justify-center gap-2 py-3 text-sm border-t border-slate-100">
          {Array.from({ length: pages }, (_, i) => i + 1).map((p) => {
            const pp = new URLSearchParams()
            pp.set('view', 'permanent_out')
            pp.set('page', String(p))
            return (
              <Link key={p} href={`?${pp.toString()}`}
                className={cn(TAP_MD, 'inline-flex items-center', p === safePage ? 'font-semibold text-blue-700' : 'text-gray-500')}>{p}</Link>
            )
          })}
        </div>
      )}
    </div>
  )
}
