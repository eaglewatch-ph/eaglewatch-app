'use client'

import { useState, useTransition } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import type { FindingRow, FindingStatus, FindingsPage } from '@/lib/post-inspections/load-findings'
import type { FindingSeverity, FindingKind } from '@/lib/post-inspections/findings'
import { setFindingStatus, runFindingsBackfill, undoFindingStatus } from './actions'
import { SeverityChip, KindChip, StatusPill, KIND_LABELS } from './FindingBadges'
import FindingsBulkBar from './FindingsBulkBar'
import EscalateFindingModal from './EscalateFindingModal'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const STATUSES: (FindingStatus | 'all')[] = ['open', 'reviewed', 'resolved', 'all']
const SEVERITIES: FindingSeverity[] = ['serious', 'warning']
const KINDS: FindingKind[] = ['equipment', 'visitation', 'turnover', 'pattern', 'distance', 'custom', 'missed_round']

export default function FindingsClient({ page, configs, canEdit, detachmentId, period }: {
  page: FindingsPage
  configs: { id: string; name: string }[]
  canEdit: boolean
  detachmentId: string | null
  period: { start: string; end: string }
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()
  const [pending, start] = useTransition()

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [escalating, setEscalating] = useState<string | null>(null)
  const clearSel = () => setSelected(new Set())
  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }
  function togglePage(checked: boolean) {
    setSelected(checked ? new Set(page.rows.map((r) => r.id)) : new Set())
  }

  function setParam(updates: Record<string, string | null>) {
    clearSel()
    writeParams((sp) => {
      sp.set('tab', 'findings')
      for (const [k, v] of Object.entries(updates)) { if (v) sp.set(k, v); else sp.delete(k) }
    })
  }
  function pageHref(updates: Record<string, string>) {
    return hrefWith((sp) => {
      sp.set('tab', 'findings')
      for (const [k, v] of Object.entries(updates)) sp.set(k, v)
    })
  }

  const status = (searchParams.get('fstatus') as FindingStatus | 'all' | null) ?? 'open'
  const severity = searchParams.get('fsev')
  const kind = searchParams.get('fkind')

  const STATUS_VERB: Record<FindingStatus, string> = {
    reviewed: 'Marked reviewed', resolved: 'Resolved', open: 'Reopened',
  }
  function act(row: FindingRow, next: FindingStatus) {
    const prev = row.status
    start(async () => {
      let res: Awaited<ReturnType<typeof setFindingStatus>>
      try {
        res = await setFindingStatus({ findingId: row.id, status: next })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'findings:status')
        // Rejected (network drop / deploy / crash) — the change may have landed and
        // setFindingStatus no longer revalidates: message, repaint once.
        toast.error(actionFailureText(e, 'Status change failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) void safeRefresh()
        return
      }
      // The server answered: a connection-lost toast the user followed is stale. A returned error revalidated nothing, so a refresh owed by an
      // earlier rejected change (it may have landed) runs now; the ok path repaints below (bare, after a result).
      const refreshOwed = noteServerReached()
      if ('error' in res) { toast.error(res.error); if (refreshOwed) void safeRefresh(); return }
      toast.success(STATUS_VERB[next], {
        duration: 12000,
        action: {
          label: 'Undo',
          onClick: async () => {
            try {
              const u = await undoFindingStatus({ items: [{ id: row.id, prev }], from: next })
              const undoRefreshOwed = noteServerReached()
              if ('error' in u) { toast.error(u.error); if (undoRefreshOwed) void safeRefresh(); return }
              if (u.applied === 0) toast.message('Nothing to undo — the finding changed since.')
              void safeRefresh()
            } catch (e) {
              addBreadcrumbLazy('action.rejected', 'findings:undo')
              // Rejected — the undo may have landed (undoFindingStatus does not revalidate):
              // message, repaint once. No unhandled rejection out of the toast handler.
              toast.error(actionFailureText(e, 'Undo failed — check your connection and try again.'))
              if (!isSignedOutRejection(e)) void safeRefresh()
            }
          },
        },
      })
      void safeRefresh()
    })
  }
  function backfill() {
    if (!detachmentId) { toast.error('Pick a single detachment first.'); return }
    start(async () => {
      try {
        const res = await runFindingsBackfill({ detachmentId, from: period.start, to: period.end })
        const refreshOwed = noteServerReached()
        if ('error' in res) { toast.error(res.error); if (refreshOwed) void safeRefresh(); return }
        toast.success(`Re-scanned — ${res.data.processed} submissions processed.`)
        void safeRefresh()
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'findings:backfill')
        // Rejected — the backfill writes findings submission by submission, so some may
        // already have landed (and it does not revalidate): message, repaint once.
        toast.error(actionFailureText(e, 'Re-scan failed — check your connection and try again. Some findings may already be updated.'))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  const allOnPageSelected = page.rows.length > 0 && page.rows.every((r) => selected.has(r.id))
  const selectionColumn: RTColumn<FindingRow> = {
    id: 'sel',
    label: (
      <label className={cn(TAP_ICON_MD, 'inline-flex shrink-0 items-center justify-center')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is a real 44x44 box and forwards the tap */}
        <input type="checkbox" aria-label="Select all on page" className="h-4 w-4 align-middle"
          checked={allOnPageSelected} onChange={(e) => togglePage(e.target.checked)} />
      </label>
    ),
    cardLabel: 'Select',
    render: (r) => (
      <label className={cn(TAP_ICON_MD, 'inline-flex shrink-0 items-center justify-center')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is a real 44x44 box and forwards the tap */}
        <input type="checkbox" aria-label={`Select finding: ${r.title}`} className="h-4 w-4 align-middle"
          checked={selected.has(r.id)} onChange={() => toggleOne(r.id)} />
      </label>
    ),
  }
  const columns: RTColumn<FindingRow>[] = [
    ...(canEdit ? [selectionColumn] : []),
    { id: 'severity', label: 'Severity', render: (r) => <SeverityChip severity={r.severity} /> },
    { id: 'kind', label: 'Kind', render: (r) => <KindChip kind={r.kind} /> },
    { id: 'title', label: 'Finding', card: 'primary', render: (r) => <span className="text-sm">{r.title}</span> },
    { id: 'det', label: 'Detachment', render: (r) => <span className="text-sm text-gray-600">{r.detachmentName}</span> },
    { id: 'created', label: 'Created', render: (r) => <span className="text-xs text-gray-500"><PhtDateTime value={r.createdAt} preset="monthDay" /></span> },
    { id: 'status', label: 'Status', render: (r) => <StatusPill status={r.status} /> },
    { id: 'actions', label: '', card: 'actions', render: (r) => (
      <div className="flex flex-wrap gap-1">
        {r.submissionId && (
          <Link className={cn('inline-flex items-center rounded border px-2 py-1 text-xs hover:bg-gray-50', TAP_MD)}
            href={`/dashboard/admin/reports/post-inspections?det=${r.detachmentId}&submission=${r.submissionId}`}>View</Link>
        )}
        {r.ias ? (
          <Link
            className={cn('inline-flex items-center rounded border border-rose-200 bg-rose-50 px-2 py-1 text-xs text-rose-700 hover:bg-rose-100', TAP_MD)}
            href={`/dashboard/admin/discipline-cases?case=${r.ias.id}`}
            title="Open the linked discipline case"
            aria-label={`Open discipline case ${r.ias.blotterCaseNo}`}
          >{r.ias.blotterCaseNo}</Link>
        ) : canEdit && (
          <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-rose-50', TAP_MD)} disabled={pending}
            onClick={() => setEscalating(r.id)}>Escalate</button>
        )}
        {canEdit && r.status === 'open' && (
          <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-blue-50', TAP_MD)} disabled={pending}
            onClick={() => act(r, 'reviewed')}>Reviewed</button>
        )}
        {canEdit && r.status !== 'resolved' && (
          <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-emerald-50', TAP_MD)} disabled={pending}
            onClick={() => act(r, 'resolved')}>Resolve</button>
        )}
        {canEdit && r.status !== 'open' && (
          <button type="button" className={cn('rounded border px-2 py-1 text-xs hover:bg-gray-50', TAP_MD)} disabled={pending}
            onClick={() => act(r, 'open')}>Reopen</button>
        )}
      </div>
    ) },
  ]

  const totalPages = Math.max(1, Math.ceil(page.total / page.pageSize))
  const selectClass = cn('rounded-md border px-2 py-1.5 text-base md:text-sm bg-white', TAP_SELECT_MD)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select className={selectClass} value={detachmentId ?? ''} aria-label="Detachment"
          onChange={(e) => setParam({ det: e.target.value || null, fpage: null })}>
          <option value="">All detachments</option>
          {configs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select className={selectClass} value={status} aria-label="Status"
          onChange={(e) => setParam({ fstatus: e.target.value === 'open' ? null : e.target.value, fpage: null })}>
          {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select className={selectClass} value={severity ?? ''} aria-label="Severity"
          onChange={(e) => setParam({ fsev: e.target.value || null, fpage: null })}>
          <option value="">All severities</option>
          {SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select className={selectClass} value={kind ?? ''} aria-label="Kind"
          onChange={(e) => setParam({ fkind: e.target.value || null, fpage: null })}>
          <option value="">All kinds</option>
          {KINDS.map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
        </select>
        {canEdit && (
          <button type="button" onClick={backfill} disabled={pending || !detachmentId}
            className={cn('ml-auto rounded-md border px-2.5 py-1.5 text-sm font-medium hover:bg-gray-50 disabled:opacity-50', TAP_MD)}>
            Re-scan findings
          </button>
        )}
      </div>

      <ResponsiveTable
        columns={columns}
        rows={page.rows}
        rowKey={(r) => r.id}
        emptyState={<p className="p-8 text-center text-sm text-gray-500">No findings match these filters.</p>}
      />

      {canEdit && selected.size > 0 && (
        <FindingsBulkBar
          ids={page.rows.filter((r) => selected.has(r.id)).map((r) => r.id)}
          onClear={clearSel}
          // FindingsBulkBar calls this on every exit, including a rejection mid-loop (partial writes): a recovery repaint, so it goes through the probe.
          onDone={() => void safeRefresh()}
        />
      )}

      {escalating && (
        <EscalateFindingModal findingId={escalating} onClose={() => setEscalating(null)} />
      )}

      <PaginationFooter
        page={page.page}
        perPage={page.pageSize}
        total={page.total}
        prevHref={page.page > 1 ? pageHref({ fpage: String(page.page - 1) }) : null}
        nextHref={page.page < totalPages ? pageHref({ fpage: String(page.page + 1) }) : null}
        onNavigate={(href) => { clearSel(); router.replace(href, { scroll: false }) }}
        onPerPageChange={(v) => setParam({ fps: String(v), fpage: null })}
      />
    </div>
  )
}
