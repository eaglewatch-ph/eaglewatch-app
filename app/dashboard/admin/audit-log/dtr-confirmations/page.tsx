// DTR confirmation audit viewer.
//
// Reads `dtr_confirmation_audit` — the audit log populated by the
// trg_dtr_confirmation_audit trigger that fires when an SA/admin
// confirms or unconfirms a dtr_entries row. Read-only timeline; no
// edits.
//
// Join notes:
//   - guard_id → employees has a real FK (#204), so the guard embeds
//     directly via PostgREST. The label no longer goes through the cell
//     (dtr_entry_id → dtr_entries is ON DELETE SET NULL now): a history
//     row whose cell was removed or rebuilt still shows its guard.
//   - actor_id and detachment_id on dtr_confirmation_audit are
//     intentionally denormalized (no FK) per the original migration's
//     "audit rows survive even after the FK target is deleted"
//     comment. So we can't embed them — they're resolved with a
//     second pair of `.in()` lookups after the main fetch.

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { notFound } from 'next/navigation'
import Link from 'next/link'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import DtrConfirmationsTable, { type DtrAuditRow } from './DtrConfirmationsTable'
import { Suspense } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { profileName } from '@/lib/profiles/profile-names'

export const metadata = { title: 'Audit Log — DTR Confirmations' }


type ActionFilter = 'all' | 'confirmed' | 'unconfirmed'

const PAGE_SIZE = 50

export default async function DtrConfirmationAuditPage({
  searchParams,
}: {
  searchParams?: Promise<{ from?: string; to?: string; action?: string; page?: string }>
}) {
  try {
    await requireAdmin()
  } catch (e) {
    if (e instanceof Error && (e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    notFound()
  }
  const sp = (await searchParams) ?? {}
  const supabase = await createClient()

  const today = getRequestTodayPHT()
  const defaultFrom = addDaysPHT(today, -30)
  const from = sp.from ?? defaultFrom
  const to   = sp.to   ?? today
  const action: ActionFilter =
    sp.action === 'confirmed' || sp.action === 'unconfirmed' ? sp.action : 'all'
  const page   = Math.max(1, parseInt(sp.page ?? '1', 10) || 1)
  const offset = (page - 1) * PAGE_SIZE

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = (supabase as any)
    .from('dtr_confirmation_audit')
    .select(`
      id, work_date, action, audited_at, actor_id, detachment_id,
      guard:employees!guard_id(full_name, guard_code)
    `, { count: 'exact' })
    .gte('audited_at', phtDayBoundsUtc(from).gteUtc)
    .lte('audited_at', phtDayBoundsUtc(to).lteUtc)
    .order('audited_at', { ascending: false })
    .range(offset, offset + PAGE_SIZE - 1)
  if (action !== 'all') q = q.eq('action', action)

  const { data, error, count } = await q
  if (error) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900 mb-4">DTR confirmation audit</h1>
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          Failed to load audit rows: {error.message}
        </div>
      </div>
    )
  }

  type RawRow = {
    id: string
    work_date: string
    action: 'confirmed' | 'unconfirmed'
    audited_at: string
    actor_id: string | null
    detachment_id: string | null
    guard: { full_name?: string; guard_code?: string } | null
  }
  const rawRows = (data ?? []) as RawRow[]
  const total      = count ?? 0
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  const actorIds = Array.from(new Set(rawRows.map((r) => r.actor_id).filter((v): v is string => !!v)))
  const detIds   = Array.from(new Set(rawRows.map((r) => r.detachment_id).filter((v): v is string => !!v)))

  const [actorsRes, detsRes] = await Promise.all([
    actorIds.length > 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (supabase as any).from('profiles').select('id, full_name, first_name, last_name').in('id', actorIds)
      : Promise.resolve({ data: [] }),
    detIds.length > 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (supabase as any).from('detachments').select('id, name').in('id', detIds)
      : Promise.resolve({ data: [] }),
  ])

  const actorById = new Map<string, { full_name: string | null; first_name: string | null; last_name: string | null }>()
  for (const a of (actorsRes.data ?? []) as { id: string; full_name: string | null; first_name: string | null; last_name: string | null }[]) {
    actorById.set(a.id, a)
  }
  const detNameById = new Map<string, string>()
  for (const d of (detsRes.data ?? []) as { id: string; name: string | null }[]) {
    if (d.name) detNameById.set(d.id, d.name)
  }

  const rows: DtrAuditRow[] = rawRows.map((r) => {
    const act   = r.actor_id ? actorById.get(r.actor_id) : null
    const guard = r.guard ?? null
    return {
      id:              r.id,
      work_date:       r.work_date,
      action:          r.action,
      auditedAtLabel:  formatPhtDateTime(r.audited_at, 'medium'),
      detachment_name: r.detachment_id ? detNameById.get(r.detachment_id) ?? null : null,
      actor_label:     r.actor_id ? profileName(act) ?? `(unnamed account ${r.actor_id.slice(0, 8)})` : '—',
      guard_label:     [guard?.guard_code, guard?.full_name].filter(Boolean).join(' · ') || '—',
    }
  })

  function pageHref(p: number): string {
    const params = new URLSearchParams()
    params.set('from', from)
    params.set('to', to)
    if (action !== 'all') params.set('action', action)
    if (p > 1) params.set('page', String(p))
    return `?${params.toString()}`
  }

  function actionHref(value: ActionFilter): string {
    const params = new URLSearchParams()
    params.set('from', from)
    params.set('to', to)
    if (value !== 'all') params.set('action', value)
    return `?${params.toString()}`
  }

  return (
    <div className="p-6 space-y-4">
      <nav className="text-sm text-gray-500">
        <Link href="/dashboard/admin/audit-log" className={cn(TAP_MD, 'inline-flex items-center md:inline hover:text-blue-600')}>Audit Log</Link>
        <span className="mx-2">&rsaquo;</span>
        <span className="text-gray-700">DTR Confirmations</span>
      </nav>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">DTR confirmation audit</h1>
          <p className="text-sm text-gray-600 mt-1">
            Every confirm / unconfirm action on a DTR cell. Source:{' '}
            <code className="text-xs bg-gray-100 px-1 rounded">dtr_confirmation_audit</code>.
          </p>
        </div>
        <Suspense fallback={null}>
          <ExportCsvButton exportPath="/dashboard/admin/audit-log/dtr-confirmations/export" label="Export CSV" />
        </Suspense>
      </div>

      {/* Pending ⇄ History toggle (sibling pages) */}
      <div className="flex gap-1" role="tablist" aria-label="DTR confirmations views">
        <Link role="tab" aria-selected="false" href="/dashboard/admin/audit-log/dtr-confirmations/pending"
          className={cn(TAP_MD, 'inline-flex items-center text-xs px-3 py-1.5 rounded-md border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 font-medium')}>
          Pending sites
        </Link>
        <span role="tab" aria-selected="true" className={cn(TAP_MD, 'inline-flex items-center text-xs px-3 py-1.5 rounded-md bg-gray-900 text-white font-medium')}>
          History
        </span>
      </div>

      <form className="flex flex-wrap items-end gap-3 rounded-md border border-gray-200 bg-white p-3">
        <label className="text-sm">
          <span className="block text-xs font-medium text-gray-700">From</span>
          <input type="date" name="from" defaultValue={from} className={cn(TAP_MD, 'mt-1 rounded border-gray-300 text-base md:text-sm py-1 px-2')} />
        </label>
        <label className="text-sm">
          <span className="block text-xs font-medium text-gray-700">To</span>
          <input type="date" name="to" defaultValue={to} className={cn(TAP_MD, 'mt-1 rounded border-gray-300 text-base md:text-sm py-1 px-2')} />
        </label>
        <input type="hidden" name="action" value={action === 'all' ? '' : action} />
        <button type="submit" className={cn(TAP_MD, 'px-3 py-1.5 rounded bg-gray-900 text-white text-sm hover:bg-gray-800')}>
          Apply
        </button>
        <div className="flex gap-1 ml-auto">
          {(['all', 'confirmed', 'unconfirmed'] as const).map((opt) => (
            <Link
              key={opt}
              href={actionHref(opt)}
              className={cn(TAP_MD, `inline-flex items-center text-xs px-2.5 py-1 rounded border ${action === opt ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'}`)}
            >
              {opt}
            </Link>
          ))}
        </div>
      </form>

      <DtrConfirmationsTable rows={rows} />

      {/* Pagination */}
      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>
          {total === 0
            ? '0 rows'
            : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} of ${total.toLocaleString()}`}
        </span>
        <div className="flex items-center gap-2">
          <Link
            href={pageHref(Math.max(1, page - 1))}
            aria-disabled={page <= 1}
            className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border border-gray-300 rounded-md hover:bg-gray-50 ${page <= 1 ? 'pointer-events-none opacity-40' : ''}`)}
          >
            ‹ Prev
          </Link>
          <span className="tabular-nums">Page {page} of {totalPages}</span>
          <Link
            href={pageHref(Math.min(totalPages, page + 1))}
            aria-disabled={page >= totalPages}
            className={cn(TAP_MD, `inline-flex items-center px-2 py-1 border border-gray-300 rounded-md hover:bg-gray-50 ${page >= totalPages ? 'pointer-events-none opacity-40' : ''}`)}
          >
            Next ›
          </Link>
        </div>
      </div>
    </div>
  )
}
